'use strict';

// Restart/resume: the host-side half of a PTY-fd handoff, shared by both session-host workers
// (workers/session-host-pool-process.js, workers/session-host-process.js are frozen-size files).
//
// Old host, on a `handoff` frame: pause every PTY read, serialize each mirror, write a 0600 manifest,
// spawn a successor from the files on disk with each PTY master as an inherited stdio fd (3 + index),
// reply `handoff-spawned`. The old host then WAITS: `handoff-release` => exit(90) (never destroy(),
// which would SIGHUP the CLIs); `handoff-abort` / deadline => resume reads and SIGKILL the successor.
// Successor: reads the manifest named by its `--handoff-manifest <path>` argv pair (handoffManifestFromArgv), rebuilds each session around a
// HandedOffPty that starts PAUSED (so an abort loses no bytes: only the old host reads until the
// first controller hello resumes the successor).

const fs = require('fs');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');
const { HandedOffPty } = require('./handed-off-pty');
const { modelExecutionRecipeMetadata } = require('./model-execution-recipe-metadata');
const { HOST_HANDOFF_EXIT_CODE, HANDOFF_DEADLINE_MS } = require('./host-control-protocol');
const { mouseModeSequences, normalizeMouseTracking, normalizeMouseEncoding, MOUSE_TRACKING_VALUES, MOUSE_ENCODING_VALUES } = require('./state-sync/surface-mouse');
// A surviving
// full-screen Claude's live mirror carries stale normal-buffer residue under its one unclosed alt enter.
const { dropNormalUnderLiveAlt } = require('./restore-seed-modes');
const { detectAgentType } = require('../public/js/agent-command');

let manifestCounter = 0;

function validModelProcessGeneration(value) { return Number.isSafeInteger(value) && value >= 0; }
function modelProcessGenerationFromEnv(env) {
  const raw = env?.CTM_MODEL_PROCESS_GENERATION;
  if (validModelProcessGeneration(raw)) return raw;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return validModelProcessGeneration(value) ? value : undefined;
}
function modelProcessGenerationMetadata(value) {
  return validModelProcessGeneration(value) ? { modelProcessGeneration: value } : {};
}
const MODEL_STORAGE_ROOT_KEYS = Object.freeze(['HOME', 'CODEX_HOME', 'CTM_CODEX_SESSIONS_DIR', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME', 'OPENCODE_DATA_DIR', 'XDG_DATA_HOME']);
// The projected keys and the strip moved to lib/launch-environment.js; re-exported from here so
// the existing importers are unchanged. The keys a lead-model switch re-projects into the launch context
// (lib/lead-model-restore-reconciliation.js projectDeferredRestoreLaunch: HOME / CODEX_HOME from the launch
// context, TMPDIR alongside them) are PROJECTED launch context, not per-session private overrides: a spawn
// still receives them, but their presence must never turn an otherwise empty override set into a private
// environment that only a surviving owner can reproduce. Anything else in the env is private and is captured
// by value.
const { PROJECTED_LAUNCH_CONTEXT_KEYS, privateOverridesFromEnv, launchEnvironmentMetadata } = require('./launch-environment');
function modelStorageRootsFromEnv(env) {
  const roots = {};
  for (const key of MODEL_STORAGE_ROOT_KEYS) {
    const value = env?.[key];
    if (typeof value === 'string' && value && Buffer.byteLength(value, 'utf8') <= 4096) roots[key] = value;
  }
  return roots;
}
function modelStorageRootsMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const roots = modelStorageRootsFromEnv(value);
  return Object.keys(roots).length ? { modelStorageRoots: roots } : {};
}

function writeHandoffManifest(dir, oldHostId, entries, { manifestPath } = {}) {
  const target = manifestPath || path.join(dir, `handoff-${oldHostId}-${++manifestCounter}.json`);
  const tmp = `${target}.tmp-${process.pid}`;
  entries = entries.map((entry) => {
    const { modelProcessGeneration, modelStorageRoots, modelExecutionRecipe, launchEnvironment, ...base } = entry;
    return { ...base, ...modelProcessGenerationMetadata(modelProcessGeneration), ...modelStorageRootsMetadata(modelStorageRoots), ...modelExecutionRecipeMetadata(modelExecutionRecipe, { sessionId: entry.sessionId, processGeneration: modelProcessGeneration }), ...launchEnvironmentMetadata(launchEnvironment, { manifest: true }) };
  });
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, oldHostId, entries }), { mode: 0o600 });
  fs.renameSync(tmp, target);
  return target;
}

function validateEntry(e, i) {
  const bad = (what) => { throw new Error(`handoff manifest entry ${i}: ${what}`); };
  if (!e || typeof e !== 'object') bad('not an object');
  if (typeof e.sessionId !== 'string' || !e.sessionId) bad('sessionId must be a non-empty string');
  if (!Number.isInteger(e.fdIndex) || e.fdIndex < 3) bad('fdIndex must be an integer >= 3');
  if (!Number.isInteger(e.pid) || e.pid <= 0) bad('pid must be a positive integer');
  if (!(e.cols > 0) || !(e.rows > 0)) bad('cols/rows must be positive');
  if (!e.mirrorSeed || typeof e.mirrorSeed.data !== 'string') bad('mirrorSeed.data must be a string');
  const m = e.mirrorSeed.mouse; // optional: absent on a manifest written by an older host
  if (m !== undefined && (!m || typeof m !== 'object' || Array.isArray(m) || !MOUSE_TRACKING_VALUES.includes(m.tracking) || !MOUSE_ENCODING_VALUES.includes(m.encoding))) bad('mirrorSeed.mouse must be {tracking, encoding}');
}

// Validates BEFORE any fd is touched; unlinks the file after a successful read.
function readHandoffManifest(manifestPath) {
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!parsed || !Array.isArray(parsed.entries)) throw new Error('handoff manifest has no entries array');
  parsed.entries.forEach((entry, index) => {
    validateEntry(entry, index);
    if (!validModelProcessGeneration(entry.modelProcessGeneration)) delete entry.modelProcessGeneration;
    const roots = modelStorageRootsMetadata(entry.modelStorageRoots);
    if (roots.modelStorageRoots) entry.modelStorageRoots = roots.modelStorageRoots;
    else delete entry.modelStorageRoots;
    const recipe = modelExecutionRecipeMetadata(entry.modelExecutionRecipe, { sessionId: entry.sessionId, processGeneration: entry.modelProcessGeneration });
    if (recipe.modelExecutionRecipe) entry.modelExecutionRecipe = recipe.modelExecutionRecipe;
    else delete entry.modelExecutionRecipe;
    // A manifest written by an older host has no field at all -- absent stays absent.
    const launchEnv = launchEnvironmentMetadata(entry.launchEnvironment, { manifest: true });
    if (launchEnv.launchEnvironment) entry.launchEnvironment = launchEnv.launchEnvironment;
    else delete entry.launchEnvironment;
  });
  fs.unlinkSync(manifestPath);
  return { entries: parsed.entries };
}

function spawnSuccessorHost({ execPath, poolPath, cwd, env, logFd, masterFds: masterFdsIn, successorSocketPath, successorEndpoint, manifestPath, spawnImpl }) {
  // The successor's control endpoint. On 'unix' it is the path every caller has always
  // exported through CTM_HOST_CONTROL_SOCKET. On a win32 pipe the secret must never reach the
  // environment -- a session's own child processes inherit it -- so the endpoint (a FRESH pipe name and
  // secret) travels in the fork IPC `host-endpoint` init frame instead, and the successor adopts it in
  // workers/secure-control-listener.js startHostControlServer.
  const endpoint = successorEndpoint || (successorSocketPath ? { kind: 'unix', address: successorSocketPath } : null);
  const useIpc = !!(endpoint && endpoint.kind !== 'unix');
  const childEnv = { ...env };
  if (successorSocketPath) childEnv.CTM_HOST_CONTROL_SOCKET = successorSocketPath;
  // The non-secret marker that pairs with the init frame below -- it tells the
  // successor to WAIT for its endpoint instead of reporting `ready` with none. A unix successor never
  // sets it (its bootstrap is the path above).
  if (useIpc) childEnv.CTM_HOST_CONTROL_ENDPOINT = 'ipc';
  delete childEnv.CTM_EXIT_IF_ORPHANED; // same rule as the manager's fork: the successor outlives its spawner
  // 'ipc' is appended AFTER the PTY master fds, so every manifest fdIndex (3 + i) is unchanged.
  const masterFds = useIpc ? [...masterFdsIn, 'ipc'] : masterFdsIn;
  // The injected spawn half (nodeSpawn is the module-level spawn() in production). Bound to the name
  // `spawn` so the spawn call keeps its reviewed main-thread launch site (lib/main-thread-lint-exemptions.json).
  const spawn = spawnImpl || nodeSpawn;
  const child = spawn(execPath, [poolPath, '--handoff-manifest', manifestPath], { cwd, env: childEnv, detached: true, stdio: ['ignore', logFd, logFd, ...masterFds] });
  child.unref();
  if (useIpc) child.send({ type: 'host-endpoint', v: 1, endpoint }, () => { /* expected: a dead channel is the child's own failure to report */ });
  return child;
}

// The per-spawn manifest path, or null when this host was not started as a handoff successor.
function handoffManifestFromArgv(argv = process.argv) {
  const i = argv.indexOf('--handoff-manifest');
  return i >= 0 && argv[i + 1] ? String(argv[i + 1]) : null;
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return !!err && err.code === 'EPERM'; /* expected: ESRCH = gone */ }
}

// listSessions() -> [{ sessionId, ptyProcess, ptyClosed, cols, rows, seq, cmd, cwd, name, outputEpoch,
//   workerDisplayContext, suppressPtyHeadlessUntilInput, mirrorFeed }]; serialize(sessionId) -> {data,cols,rows}|null.
const REPAINT_NUDGE_MS = 80;
// The old host's painted-seal await is bounded. A seal runs on its session's own op chain; a wedged chain
// (a dead libuv pool) never comes back, and no deadline is long enough to wait it out. Losing the race costs a
// restart break in that session's painted rows (an unsealed stretch cannot be joined), never the whole handoff.
const HANDOFF_SEAL_TIMEOUT_MS = 1000;

function createHandoff({ hostId, workerPath, controlSocketPath, listSessions, serialize, mirrorStatus, headless, send, log = () => {}, setTimer = setTimeout, spawnSuccessor = spawnSuccessorHost }) {
  let active = null;
  let restoredProcs = [];
  // Probe frame; a successor's `send` holds it until the first controller is attached (lib/probe-frame-hold.js).
  function diagnostic(sessionId, event, details) { send({ type: 'host-diagnostic', sessionId, event, details }); }

  function abort(reason, reply) {
    const cur = active;
    if (!cur) return;
    active = null;
    if (cur.timer) clearTimeout(cur.timer);
    // This host keeps its sessions: reopen the painted-row logs begin() sealed before the PTY reads resume (the per-session op queue runs it ahead of their feeds).
    for (const sessionId of cur.sealed || []) {
      try {
        Promise.resolve(headless.handleMessage({ type: 'painted-reopen', sessionId }))
          .catch((err) => send({ type: 'host-error', sessionId, message: err && err.message, code: 'handoff_painted_reopen_failed' }));
      } catch (err) { send({ type: 'host-error', sessionId, message: err && err.message, code: 'handoff_painted_reopen_failed' }); }
    }
    for (const s of cur.paused) {
      try { if (!s.ptyClosed) s.ptyProcess.resume(); } catch (err) { send({ type: 'host-error', sessionId: s.sessionId, message: err.message, code: 'handoff_resume_failed' }); }
    }
    if (cur.child && cur.child.pid && isAlive(cur.child.pid)) {
      try { process.kill(cur.child.pid, 'SIGKILL'); } catch { /* expected: successor already gone */ }
    }
    if (cur.manifestPath) { try { fs.unlinkSync(cur.manifestPath); } catch { /* expected: successor already consumed it */ } }
    (reply || send)({ type: 'handoff-aborted', handoffId: cur.handoffId, reason });
  }

  // One session's painted-seal, raced against HANDOFF_SEAL_TIMEOUT_MS: resolves when the seal completes (its
  // timer then cleared) or when the bound expires, in which case the handoff proceeds and the loss is reported.
  // A rejecting seal still rejects (the begin() catch aborts the handoff, unchanged).
  function raceSeal(sessionId) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimer(() => {
        if (settled) return;
        settled = true;
        diagnostic(sessionId, 'host-handoff-seal-timeout', { timeoutMs: HANDOFF_SEAL_TIMEOUT_MS, oldHostId: hostId });
        resolve();
      }, HANDOFF_SEAL_TIMEOUT_MS);
      timer?.unref?.();
      Promise.resolve(headless.handleMessage({ type: 'painted-seal', sessionId })).then(
        () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); },
        (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(err); },
      );
    });
  }

  async function begin(msg, reply) {
    const handoffId = String(msg.handoffId || '');
    if (active) { reply({ type: 'handoff-aborted', handoffId, reason: 'already-in-progress' }); return; }
    const cur = active = { handoffId, paused: [], child: null, manifestPath: '', timer: null };
    const deadlineMs = Number(msg.deadlineMs) > 0 ? Number(msg.deadlineMs) : HANDOFF_DEADLINE_MS;
    cur.timer = setTimeout(() => { if (active === cur) abort('deadline'); }, deadlineMs);
    cur.timer.unref?.();
    try {
      for (const s of listSessions()) {
        if (!s.ptyProcess || s.ptyClosed) continue;
        s.ptyProcess.pause();
        cur.paused.push(s);
      }
      // Every seed is issued concurrently -- each `serialize` keeps its own 2 000 ms cap, so N sessions cost
      // one cap, not N. The mirrorFeed flush still lands immediately before its own session's serialize.
      const seeds = new Map(await Promise.all(cur.paused.map(async (s) => {
        s.mirrorFeed?.flush?.({ force: true });
        const snap = await serialize(s.sessionId);
        // Probe (observe only): what the seed carries vs what the mirror believed at the same instant.
        const seedData = String((snap && snap.data) || '');
        diagnostic(s.sessionId, 'host-handoff-mirror-seed', {
          mouseBefore: (snap && snap.mouse) || null,
          seedMouseApplied: !!(snap && snap.mouse && typeof snap.mouse === 'object') && mouseModeSequences(snap.mouse) !== '',
          seedMouseEnables: (seedData.match(/\x1b\[\?100[0236]h/g) || []).length,
          seedAltScreen: seedData.includes('\x1b[?1049h'),
          seedBytes: Buffer.byteLength(seedData),
          oldHostId: hostId,
        });
        return [s.sessionId, snap];
      })));
      if (active !== cur) return; // aborted (deadline) while serializing
      // This host exits without its headless close(): seal each painted-row stretch (with its last screen) and flush the
      // log now, before the successor exists to load it -- an unsealed stretch cannot be joined (a restart break).
      // Every id is listed BEFORE any seal is queued (so an abort that lands mid-seal still reopens all of them,
      // the per-session op queue running each reopen after its seal), and every seal is raced against
      // HANDOFF_SEAL_TIMEOUT_MS, so one wedged op chain cannot hold the handoff past its bound.
      cur.sealed = cur.paused.map((s) => s.sessionId);
      await Promise.all(cur.paused.map((s) => raceSeal(s.sessionId)));
      if (active !== cur) return; // aborted (deadline) while sealing
      const running = cur.paused.filter((s) => !s.ptyClosed);
      const entries = running.map((s, i) => {
        const snap = seeds.get(s.sessionId) || { data: '', cols: s.cols, rows: s.rows };
        return {
          sessionId: s.sessionId, fdIndex: 3 + i, pid: s.ptyProcess.pid, cols: s.cols, rows: s.rows, seq: s.seq || 0,
          cmd: s.cmd || '', cwd: s.cwd || '', name: s.name || '', outputEpoch: s.outputEpoch || '',
          ...modelProcessGenerationMetadata(s.modelProcessGeneration),
          ...modelStorageRootsMetadata(s.modelStorageRoots),
          ...modelExecutionRecipeMetadata(s.modelExecutionRecipe),
          ...launchEnvironmentMetadata(s.launchEnvironment, { manifest: true }),
          // Identity only: the context also carries the runtime render cache (Sets/Maps JSON turns into {}).
          workerDisplayContext: s.workerDisplayContext ? { agentRole: s.workerDisplayContext.agentRole, _workerAgent: s.workerDisplayContext._workerAgent, cwd: s.workerDisplayContext.cwd } : null,
          suppressPtyHeadlessUntilInput: !!s.suppressPtyHeadlessUntilInput,
          mirrorSeed: {
            data: String(snap.data || ''), cols: Number(snap.cols) || s.cols, rows: Number(snap.rows) || s.rows,
            ...(snap.mouse && typeof snap.mouse === 'object' ? { mouse: { tracking: normalizeMouseTracking(snap.mouse.tracking), encoding: normalizeMouseEncoding(snap.mouse.encoding) } } : {}),
          },
        };
      });
      const successorSocketPath = String(msg.successorSocketPath || '');
      cur.manifestPath = writeHandoffManifest(path.dirname(controlSocketPath || successorSocketPath), hostId, entries, { manifestPath: msg.manifestPath || undefined });
      cur.child = spawnSuccessor({
        execPath: process.execPath, poolPath: workerPath, cwd: process.cwd(), env: process.env, logFd: 1,
        masterFds: running.map((s) => s.ptyProcess.fd), successorSocketPath,
        successorEndpoint: msg.successorEndpoint || null, manifestPath: cur.manifestPath,
      });
      cur.child.once('error', (err) => { if (active === cur) abort(`successor-error:${err.code || err.message}`); });
      cur.child.once('exit', (code) => { if (active === cur) abort(`successor-exited:${code}`); });
      if (!cur.child.pid) return; // the async 'error' above aborts
      reply({ type: 'handoff-spawned', handoffId, successorPid: cur.child.pid, successorSocketPath, sessionIds: running.map((s) => s.sessionId) });
    } catch (err) {
      abort(`begin-failed:${err && err.message}`, reply);
    }
  }

  // Returns true when the frame was consumed (handoff control frame, or a mutation refused mid-handoff).
  function intercept(msg, reply) {
    switch (msg.type) {
      case 'handoff': begin(msg, reply).catch((err) => abort(`begin-failed:${err && err.message}`, reply)); return true;
      case 'handoff-release':
        if (!active || active.handoffId !== String(msg.handoffId || '')) { reply({ type: 'handoff-aborted', handoffId: String(msg.handoffId || ''), reason: 'no-such-handoff' }); return true; }
        clearTimeout(active.timer);
        reply({ type: 'handoff-ack', handoffId: active.handoffId });
        setImmediate(() => process.exit(HOST_HANDOFF_EXIT_CODE)); // never destroy()/kill()/cleanup here: the CLIs live on
        return true;
      case 'handoff-abort': abort(String(msg.reason || 'abort'), reply); return true;
      case 'input': case 'resize': case 'kill':
        if (!active) return false;
        reply({ type: 'handoff-in-progress', sessionId: String(msg.sessionId || ''), handoffId: active.handoffId });
        return true;
      default: return false;
    }
  }

  // Successor startup. adopt(entry, proc) wires the worker's own session state; markInvalid(entry, err) records a
  // bad entry as exited{handoff-invalid}. Resolves the number of restored sessions.
  async function restore(manifestPath, { adopt, markInvalid }) {
    const { entries } = readHandoffManifest(manifestPath);
    let restored = 0;
    for (const entry of entries) {
      try {
        if (!isAlive(entry.pid)) throw new Error(`pid ${entry.pid} is dead`);
        await Promise.resolve(headless.handleMessage({ type: 'create', sessionId: entry.sessionId, cols: entry.cols, rows: entry.rows, outputEpoch: String(entry.outputEpoch || '') }));
        // The seed data is the serialize output with the mouse enables stripped; re-apply the mirror's own mode.
        // A full-screen Claude keeps its alternate screen across the handoff, so its seed carries the stale
        // normal-buffer residue under that unclosed enter -- drop it here (every other agent is fed verbatim).
        const scrub = detectAgentType(entry.cmd) === 'claude'
          ? dropNormalUnderLiveAlt(entry.mirrorSeed.data)
          : { data: entry.mirrorSeed.data, normalPrefixBytesDropped: 0 };
        const seedFeed = scrub.data + mouseModeSequences(entry.mirrorSeed.mouse);
        if (seedFeed) {
          Promise.resolve(headless.handleMessage({ type: 'feed', sessionId: entry.sessionId, data: seedFeed, seed: true }))
            .then(() => restoredDiagnostic(entry.sessionId, scrub.normalPrefixBytesDropped))
            .catch((err) => send({ type: 'host-error', sessionId: entry.sessionId, message: err.message, code: 'headless_seed_feed_failed' }));
        }
        const proc = new HandedOffPty({ fd: entry.fdIndex, pid: entry.pid, cols: entry.cols, rows: entry.rows, paused: true });
        restoredProcs.push({ entry, proc });
        adopt(entry, proc);
        restored += 1;
        log(`[handoff] restored ${entry.sessionId.slice(0, 8)} pid=${entry.pid} fd=${entry.fdIndex}`);
      } catch (err) {
        log(`[handoff] invalid ${String(entry.sessionId).slice(0, 8)}: ${err && err.message}`);
        markInvalid(entry, err);
      }
    }
    return restored;
  }

  // Probe: the successor's mirror modes once the seed feed has been applied (the `mirror` shape).
  async function restoredDiagnostic(sessionId, normalPrefixBytesDropped = 0) {
    if (typeof mirrorStatus !== 'function') return;
    const mirror = await mirrorStatus(sessionId);
    diagnostic(sessionId, 'host-handoff-mirror-restored', { mirror: mirror || null, successorHostId: hostId, normalPrefixBytesDropped });
  }

  // A handed-off PTY keeps its kernel size, so no SIGWINCH is delivered and an alt-screen TUI never repaints into the
  // successor's fresh mirror. Two different sizes (XNU raises SIGWINCH only when the winsize differs) force the repaint;
  // the headless nudge bracket suppresses the transient size, same as server.js handleReflow.
  function nudge({ entry, proc }, phase) {
    const { cols, rows, sessionId } = entry;
    const enterCols = cols > 20 ? cols - 1 : cols + 1;
    // A controller resize that landed between the enter nudge and this exit (the timer can run late under load) owns the
    // size: reverting to the manifest size would undo the user's resize, so only close the headless bracket at it.
    const owned = phase === 'exit' && Number.isFinite(proc.cols) && Number.isFinite(proc.rows)
      && !(proc.cols === enterCols && proc.rows === rows) && !(proc.cols === cols && proc.rows === rows);
    const useCols = owned ? proc.cols : (phase === 'enter' ? enterCols : cols);
    const useRows = owned ? proc.rows : rows;
    if (!owned) {
      try {
        proc.resize(useCols, useRows);
        diagnostic(sessionId, 'pty-resize-applied', { site: 'host-handoff-nudge', cols: useCols, rows: useRows, intent: phase }); // whole-surface convergence
      } catch (err) { send({ type: 'host-error', sessionId, message: err.message, code: 'handoff_repaint_nudge_failed' }); }
    }
    try {
      headless.handleMessage({ type: 'resize', sessionId, cols: useCols, rows: useRows, nudge: phase });
    } catch (err) { send({ type: 'host-error', sessionId, message: err.message, code: 'handoff_repaint_nudge_failed' }); }
  }

  // First controller hello on a successor: only now do the restored PTYs start being read, then get the repaint nudge.
  function resumeRestored() {
    const batch = restoredProcs;
    restoredProcs = [];
    for (const { proc } of batch) proc.resume();
    if (!batch.length) return;
    for (const item of batch) nudge(item, 'enter');
    const t = setTimer(() => { for (const item of batch) nudge(item, 'exit'); }, REPAINT_NUDGE_MS);
    if (t && typeof t.unref === 'function') t.unref();
    log(`[handoff] repaint-nudge ${batch.length} sessions`);
  }

  return { intercept, restore, resumeRestored, isActive: () => !!active };
}

module.exports = { HANDOFF_SEAL_TIMEOUT_MS, handoffManifestFromArgv, writeHandoffManifest, readHandoffManifest, spawnSuccessorHost, createHandoff, validModelProcessGeneration, modelProcessGenerationFromEnv, modelProcessGenerationMetadata, modelStorageRootsFromEnv, modelStorageRootsMetadata, PROJECTED_LAUNCH_CONTEXT_KEYS, privateOverridesFromEnv, launchEnvironmentMetadata };

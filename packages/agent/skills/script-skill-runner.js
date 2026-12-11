'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { findSkill } = require('./skill-loader');
const { homeDir, homeEnv } = require('@memda/shared/platform/fs-path.js');
const { ParentOwnerRequestBridge } = require('../lib/parent-owner-request-bridge');
const { boolFlag } = require('../lib/env-flags');

const MEMDA_DIR = path.join(__dirname, '..');
const DEFAULT_SKILL_KILL_GRACE_MS = 1500;

// A script-skill
// child keeps its read-only brain, but its WRITES go through the daemon over an
// IPC channel this runner opens. The channel's parent side is the SAME owner-request
// handler the daemon hands the runtime process pool (lib/runtime-process-pool.js
// `_handleOwnerRequest` → workerRequestHandler); the daemon injects it here at boot
// (`setOwnerRequestHandler`, agent.js). A process that already holds an owner bridge
// of its own (a scheduler/runtime worker child) uses that instead, so a job-runner
// child forwards the write up one hop. When neither is reachable (a hand run of
// `node run.js`, or a caller that passes no handler) there is no channel and no
// role — the child sees no bridge and writes as the owner, exactly as today.
let _ownerRequestHandler = null;

function setOwnerRequestHandler(handler) {
  _ownerRequestHandler = typeof handler === 'function' ? handler : null;
}

// Resolve the parent-side owner handler for one run: an explicit option (tests pass
// a stub) wins; then the daemon-injected handler; then this process's own bridge
// (the shared owner client in the daemon, or the parent-owner IPC client in a
// runtime worker child). `null` means "no bridge" — do NOT open a channel then.
function resolveOwnerRequestHandler(opts = {}) {
  if (typeof opts.ownerRequestHandler === 'function') return opts.ownerRequestHandler;
  if (typeof _ownerRequestHandler === 'function') return _ownerRequestHandler;

  try {
    const { getSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
    const client = getSharedBrainOwnerClient();
    if (client && typeof client.request === 'function') {
      return (request) => client.request(request.op, request.payload || {}, request.options || {});
    }
  } catch { /* expected: this process has no owner-worker client module (a worker child or a bare node run) — fall through to the parent IPC route */ }

  try {
    const ownerClient = require('../lib/parent-brain-owner-client');
    if (ownerClient.isAvailable()) {
      return (request) => ownerClient.request(request.op, request.payload || {}, request.options || {});
    }
  } catch { /* expected: no parent IPC transport (a bare `node run.js`) — the child then gets no bridge */ }

  return null;
}

// Host the child's `brainOwnerRequest` / `brainOwnerCancel` messages, mirroring
// lib/runtime-process-pool.js `_handleOwnerRequest`: admission + cancellation ride
// a ParentOwnerRequestBridge keyed by the child, and the reply is the same
// `{ type: 'brainOwnerResponse', requestId, result|error }` shape the child client
// (lib/parent-brain-owner-client.js `handleMessage`) expects.
function hostOwnerRequests(child, handler) {
  const bridge = new ParentOwnerRequestBridge();
  child.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'brainOwnerRequest') {
      Promise.resolve()
        .then(() => bridge.invoke(child, message, (signal) => handler({
          type: 'brainOwnerRequest',
          op: message.op,
          payload: message.payload || {},
          options: { ...(message.options || {}), signal },
          workerName: 'script-skill',
          workerSlot: 0,
        })))
        .then((reply) => {
          try {
            child.send({ type: 'brainOwnerResponse', requestId: message.requestId, ...reply });
          } catch { /* expected: the child's IPC channel closed before its owner reply landed; the child-side request settles on its own deadline */ }
        }, () => { /* expected: the bridge never rejects (invoke catches), but a transport failure must not become an unhandled rejection */ });
    } else if (message.type === 'brainOwnerCancel') {
      bridge.cancel(child, message.requestId);
    }
  });
  child.on('close', () => {
    try { bridge.cancelSource(child); } catch { /* expected: best-effort cancel of a child that already exited */ }
  });
}

function nonNegativeIntValue(value, fallback, max = Number.POSITIVE_INFINITY) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, Math.max(0, n));
}

function createSkillTimeoutError(skill, timeoutMs) {
  const err = new Error(`Script skill "${skill?.name || 'unknown'}" timed out after ${timeoutMs}ms`);
  err.code = 'MEMDA_TASK_TIMEOUT';
  err.timeoutMs = timeoutMs;
  err.skill = skill?.name || null;
  return err;
}

async function runScriptSkillByName(skillName, task = {}, opts = {}) {
  const skill = opts.skill || findSkill(skillName);
  if (!skill) throw new Error(`Skill not found: ${skillName}`);
  return runScriptSkill(skill, task, opts);
}

function runScriptSkill(skill, task = {}, opts = {}) {
  if (!skill || skill.execution !== 'script') {
    throw new Error(`Skill "${skill?.name || 'unknown'}" is not script-based`);
  }
  const entryPath = resolveSkillEntry(skill);
  const skillConfig = buildSkillConfig(skill, task);
  const args = buildSkillArgs(skill, skillConfig);
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  log(`Running: node ${entryPath}${args.length ? ' ' + args.join(' ') : ''}`);

  // Cap raised from 240s to 600s: skills may declare `timeout_ms` up to 10 min
  // (LLM reply generation legitimately needs minutes). Computed before spawn so
  // the child can size its INNER budgets (chat timeouts) to fit inside the
  // OUTER kill window via MEMDA_SKILL_TIMEOUT_MS — the historical inversion
  // (outer 30s < inner 240s) killed every real LLM reply mid-flight.
  const timeoutMs = nonNegativeIntValue(opts.timeoutMs, 0, 600000);

  // Only open the owner channel (and hand the child the tool-process role that
  // makes lib/parent-brain-owner-client.js `isAvailable()` true) when a parent-side
  // handler actually exists. Setting the role without the channel would let the child
  // believe it can reach an owner it cannot.
  const ownerRequestHandler = resolveOwnerRequestHandler(opts);
  const ownerBridgeEnabled = typeof ownerRequestHandler === 'function';

  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      ...homeEnv(homeDir()),
      MEMDA_SKILL_CONFIG: JSON.stringify(skillConfig),
      // This env is the DAEMON's, so the child would otherwise inherit
      // MEMDA_PROCESS_ROLE='memda-daemon' and open the live brain read-write.
      // A script skill reads; its writes go through the daemon.
      MEMDA_BRAIN_OPEN: 'readonly',
      ...(ownerBridgeEnabled ? {
        MEMDA_PROCESS_ROLE: 'memda-tool-process',
        // Mark this spawn so the child-side bootstrap below (the runner
        // preloaded with `-r`) installs the owner-response handler; unset
        // anywhere else, so nothing else registers a stray `process.on('message')`.
        MEMDA_SCRIPT_SKILL_OWNER_BOOTSTRAP: '1',
      } : {}),
      MEMDA_SKILL_DIR: skill.dir,
      MEMDA_SRC_DIR: MEMDA_DIR,
      // Script skills run as dedicated short-lived subprocesses that open their own
      // brain.db connection (brain.initDb()). The daemon's brain lock defaults to a 0ms
      // fail-fast (correct for the daemon event loop, which must never Atomics.wait), but
      // inherited by a subprocess that means it ABORTS the instant the daemon holds the
      // lock for a single statement — observed as ~272 "SQLite write lock busy" aborts
      // (skill Exit code 1, dropped calendar/email syncs). A subprocess can
      // safely block-wait briefly and retry, so give it a bounded timeout. In practice
      // the lock frees in <100ms; 5s is just the ceiling. Caller env still wins.
      MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS:
        process.env.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS || '5000',
      // The child's total execution budget (0 = unlimited). Skills use this to
      // fit inner timeouts (LLM chat budgets) INSIDE the outer kill window.
      MEMDA_SKILL_TIMEOUT_MS: String(timeoutMs),
      ...(opts.env || {}),
    };
    if (task.checkpoint) env.MEMDA_CHECKPOINT = task.checkpoint;

    // A bridged child preloads THIS module (`-r`) so it installs the
    // owner-response handler its client needs — lib/parent-brain-owner-client.js
    // does not self-register (see workers/runtime-worker.js, which wires
    // `parentBrainOwner.handleMessage` the same way). The guarded block at the
    // bottom of this file keys off MEMDA_SCRIPT_SKILL_OWNER_BOOTSTRAP, set only
    // on this spawn; `-r` is consumed by node, so the skill still sees its own
    // argv untouched.
    const nodeArgs = ownerBridgeEnabled
      ? ['-r', __filename, entryPath, ...args]
      : [entryPath, ...args];
    const child = spawn(process.execPath, nodeArgs, {
      cwd: opts.cwd || MEMDA_DIR,
      env,
      stdio: ownerBridgeEnabled ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    });
    if (ownerBridgeEnabled) hostOwnerRequests(child, ownerRequestHandler);
    if (typeof opts.onProcess === 'function') opts.onProcess(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timeoutTimer = null;
    let killTimer = null;
    const killGraceMs = nonNegativeIntValue(opts.killGraceMs, DEFAULT_SKILL_KILL_GRACE_MS, 10000);
    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      timeoutTimer = null;
      killTimer = null;
    };
    const finish = (fn, value, code = null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (typeof opts.onClose === 'function') opts.onClose(child, code);
      fn(value);
    };
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        log(`[timeout] Script skill exceeded ${timeoutMs}ms; stopping process...`);
        try { child.kill('SIGTERM'); } catch {}
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, killGraceMs);
        killTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      for (const line of chunk.split('\n').filter(Boolean)) {
        log(line);
        if (line.startsWith('CHECKPOINT:') && typeof opts.onCheckpoint === 'function') {
          try {
            const maybePromise = opts.onCheckpoint(line.slice(11).trim());
            if (maybePromise && typeof maybePromise.catch === 'function') {
              maybePromise.catch(err => log(`[checkpoint skipped] ${err?.message || err}`));
            }
          } catch (err) {
            log(`[checkpoint skipped] ${err?.message || err}`);
          }
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      for (const line of chunk.split('\n').filter(Boolean)) log(`[stderr] ${line}`);
    });
    child.on('close', (code) => {
      if (timedOut) {
        finish(reject, createSkillTimeoutError(skill, timeoutMs), code);
        return;
      }
      if (code !== 0 && code !== null) {
        finish(reject, new Error(`Exit code ${code}: ${stderr.slice(0, 500)}`), code);
        return;
      }
      let output = stdout.trim();
      if (stderr.trim()) output += '\n[stderr] ' + stderr.trim();
      finish(resolve, output, code);
    });
    child.on('error', (err) => {
      finish(reject, err, null);
    });
  });
}

function resolveSkillEntry(skill) {
  const entry = skill.entry || 'run.js';
  const entryPath = path.resolve(skill.dir, entry);
  const lexicalSkillRel = path.relative(path.resolve(skill.dir), entryPath);
  const lexicalMemdaRel = path.relative(MEMDA_DIR, entryPath);
  const lexicallyInsideSkill = !lexicalSkillRel.startsWith('..') && !path.isAbsolute(lexicalSkillRel);
  const lexicallyInsideMemda = !lexicalMemdaRel.startsWith('..') && !path.isAbsolute(lexicalMemdaRel);
  if (!lexicallyInsideSkill && !lexicallyInsideMemda) {
    throw new Error(`Script skill ${skill.name} entry escapes skill and Memda directories`);
  }
  if (!fs.existsSync(entryPath)) {
    throw new Error(`Skill entry point not found: ${entryPath}`);
  }
  const realEntryPath = fs.realpathSync(entryPath);
  const realSkillDir = fs.realpathSync(skill.dir);
  const realMemdaDir = fs.realpathSync(MEMDA_DIR);
  const skillRel = path.relative(realSkillDir, realEntryPath);
  const memdaRel = path.relative(realMemdaDir, realEntryPath);
  const insideSkillDir = !skillRel.startsWith('..') && !path.isAbsolute(skillRel);
  const insideMemda = !memdaRel.startsWith('..') && !path.isAbsolute(memdaRel);
  if (!insideSkillDir && !insideMemda) {
    throw new Error(`Script skill ${skill.name} entry escapes skill and Memda directories`);
  }
  return realEntryPath;
}

function buildSkillConfig(skill, task = {}) {
  const skillConfig = {};
  if (skill.config) {
    for (const [key, value] of Object.entries(skill.config)) {
      if (value && typeof value === 'object' && value.default !== undefined) {
        skillConfig[key] = value.default;
      }
    }
  }
  let taskConfig = {};
  if (task.skill_config) {
    if (typeof task.skill_config === 'string') {
      try {
        taskConfig = JSON.parse(task.skill_config);
      } catch {
        taskConfig = {};
      }
    } else {
      taskConfig = task.skill_config;
    }
  }
  return { ...skillConfig, ...taskConfig };
}

function buildSkillArgs(skill, skillConfig = {}) {
  const args = [...(skill.args || [])].map(arg => String(arg));
  if (skillConfig.mode && !args.includes(skillConfig.mode) && skill.name === 'slack-backfill') {
    args.push(String(skillConfig.mode));
    if (skillConfig.month) args.push(String(skillConfig.month));
  }
  return args;
}

module.exports = {
  buildSkillArgs,
  buildSkillConfig,
  hostOwnerRequests,
  resolveOwnerRequestHandler,
  resolveSkillEntry,
  runScriptSkill,
  runScriptSkillByName,
  setOwnerRequestHandler,
};

// Child-side bootstrap. `runScriptSkill` preloads this module into a bridged
// script-skill child (`node -r script-skill-runner.js run.js …`) and flags it, so the
// child installs the owner-response handler that lib/parent-brain-owner-client.js's
// request() needs to settle — the client never self-registers (workers/runtime-worker.js
// wires the same handler by hand). The flag is set ONLY on that spawn, so requiring this
// module in the daemon, a runtime worker, or a test is a no-op.
if (boolFlag('MEMDA_SCRIPT_SKILL_OWNER_BOOTSTRAP', false) && typeof process.send === 'function') {
  try {
    const ownerClient = require('../lib/parent-brain-owner-client');
    const channel = process.channel;
    // A connected IPC channel is a ref'd handle in the child, so it would keep a one-shot
    // script skill alive forever (the child never exits; the runner then waits out its full
    // timeout). Unref it so the skill still exits naturally when its work is done, and ref
    // it again for exactly as long as an owner request is in flight — that reply is the one
    // thing the child is then waiting on. `insertMemoryBatch`/`brainCall`/… call the
    // module-local `request`, so wrapping each exported op (not `request` alone) is what
    // keeps the in-flight count honest. (process.send itself cannot be wrapped: it is a
    // non-writable property, so an assignment is silently ignored.)
    const REQUEST_OPS = [
      'request', 'insertMemoryBatch', 'insertMemoryIndexBatch', 'setKv', 'setKvBatch',
      'upsertCheckpoint', 'brainCall',
    ];
    let inFlight = 0;
    const release = () => {
      inFlight = Math.max(0, inFlight - 1);
      if (inFlight === 0) { try { channel?.unref?.(); } catch { /* expected: the channel can already be torn down at exit */ } }
    };
    for (const name of REQUEST_OPS) {
      const original = ownerClient[name];
      if (typeof original !== 'function') continue;
      ownerClient[name] = function (...args) {
        inFlight += 1;
        try { channel?.ref?.(); } catch { /* expected: no channel to ref — the request then settles on its own deadline */ }
        let result;
        try {
          result = original.apply(this, args);
        } catch (err) {
          release();
          throw err;
        }
        if (result && typeof result.then === 'function') result.then(release, release);
        else release();
        return result;
      };
    }
    process.on('message', (message) => {
      try { ownerClient.handleMessage(message); } catch { /* expected: a malformed or already-settled owner response must not crash the skill child; the pending request settles on its own deadline */ }
    });
    try { channel?.unref?.(); } catch { /* expected: no IPC channel to unref — nothing keeps the child alive then */ }
  } catch { /* expected: no owner client resolvable in this process tree — the child then simply has no bridge */ }
}

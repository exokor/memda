#!/usr/bin/env node
'use strict';

// The MACHINE-LEVEL "one program batch gate at a time" slot.
//
// "Gates are a program resource. At most one program batch gate per machine at a time, and
// lane pre-checks never run while a batch gate runs on the same machine." This file is the whole
// mechanism: an atomic `mkdir` lock holding one holder record, plus the two waiting verbs the two
// callers need.
//
//   tools/pre-commit-hook.sh   a PROGRAM BATCH commit (the batch commit's hook IS the
//                            batch gate) takes the slot for its full gate and releases it on exit
//                            (EXIT trap), so two programs closing batches on one machine gate
//                            sequentially.
//   tools/pre-commit-hook.sh a PROGRAM LANE pre-check (focused tier) waits for the slot to
//                            be free first (`wait-free`), bounded, printing the holder while it
//                            waits; on timeout it exits 75 and the hook refuses the commit rather
//                            than piling a lane pre-check on top of a batch gate.
//
// The slot is a DIRECTORY, created with `mkdir` — the only atomic create-or-fail primitive
// available without a daemon — at
//
//   ${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/program-gate-slot/
//
// holding `holder.json` = `{pid, batchId, tree, startedAtMs}`. `pid` is the pid of the WAITING
// PROCESS (the hook that owns the gate, NOT this helper's short-lived process), which is why every
// verb takes `--pid`; the default is this process's parent, i.e. the shell that spawned it.
//
// A holder whose pid is dead is stale and is reclaimed by the next acquirer. A directory
// whose holder record is not readable YET is given a short grace period (the writer has just
// `mkdir`ed and is about to rename its record in) before it counts as stale too.
//
// ADVISORY DISCIPLINE (same as tools/gate-run-record.js): every failure to hold the lock is a
// timeout or a clean refusal, never a crash that changes a gate's verdict; the caller decides what
// a busy slot means.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** The machine-level slot directory name under `${XDG_STATE_HOME}/ctm-memda/`. */
const SLOT_DIRNAME = 'program-gate-slot';
const HOLDER_FILENAME = 'holder.json';
/** Poll step while waiting. */
const POLL_MS = 250;
/** How long a freshly `mkdir`ed directory with no readable holder record is trusted as live. */
const HOLDER_GRACE_MS = 2000;
/** Default bound for `acquire`/`wait-free` when `--wait-ms` is not given (10 min). */
const DEFAULT_WAIT_MS = 10 * 60 * 1000;
/** The one exit code both waiting verbs use for "the slot is still held" (sysexits EX_TEMPFAIL). */
const EXIT_TIMEOUT = 75;
/** The integrator's commit hand-off: the batch id it stamps on its own commit process. */
const BATCH_ENV = 'CTM_PROGRAM_BATCH_GATE';

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** `${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda` — the same root tools/gate-run-record.js owns. */
function stateRoot(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  const explicit = nonEmpty(source.XDG_STATE_HOME) ? String(source.XDG_STATE_HOME).trim() : '';
  const base = explicit || path.join(nonEmpty(source.HOME) ? String(source.HOME) : os.homedir(), '.local', 'state');
  return path.join(base, 'ctm-memda');
}

/** The slot directory: `--dir` wins (tests), else the machine-level default. */
function slotDirFor(options = {}) {
  if (nonEmpty(options.dir)) return path.resolve(String(options.dir).trim());
  return path.join(stateRoot(options.env), SLOT_DIRNAME);
}

function holderPathFor(dir) {
  return path.join(dir, HOLDER_FILENAME);
}

/** Signal-0 liveness probe: EPERM is "alive but not ours", every other error is "gone". */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* expected: ESRCH for a dead holder; EPERM means the process exists but is another user's */
    return Boolean(error && error.code === 'EPERM');
  }
}

function readJsonSafe(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch (error) {
    /* expected: absent, half-written or foreign JSON is "no record", never a crash */
    return null;
  }
}

function readHolder(dir) {
  return readJsonSafe(holderPathFor(dir));
}

function dirMtimeMs(dir) {
  try {
    return Math.round(fs.statSync(dir).mtimeMs);
  } catch (error) {
    /* expected: the directory went away between the readdir and the stat — "gone", not an error */
    return null;
  }
}

/** A holder is stale when its owner is gone; a just-created, not-yet-stamped directory is not. */
function holderStale(dir, holder, nowMs) {
  if (holder && Number.isInteger(holder.pid) && holder.pid > 0) return !isPidAlive(holder.pid);
  const mtimeMs = dirMtimeMs(dir);
  if (mtimeMs === null) return true;
  return nowMs - mtimeMs >= HOLDER_GRACE_MS;
}

function describeHolder(holder) {
  if (!holder) return 'holder=unstamped';
  return `batch=${holder.batchId || '?'} pid=${holder.pid} tree=${holder.tree || '?'} since=${holder.startedAtMs || '?'}`;
}

/** `mkdir` (atomic create-or-fail), then the owner record inside it via tmp+rename. */
function tryClaim(dir, record) {
  // The PARENT may not exist yet (`${XDG_STATE_HOME}/ctm-memda` on a fresh machine): creating it
  // is not part of the lock, and it is idempotent, so it happens outside the create-or-fail step.
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  try {
    fs.mkdirSync(dir);
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    throw error;
  }
  const tmp = path.join(dir, `${HOLDER_FILENAME}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, holderPathFor(dir));
  return true;
}

/** Block the calling thread without a timer (no new timer surface, no event-loop dependency). */
function sleepMs(ms) {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, Math.max(1, Math.round(ms)));
}

function normalizeWait(waitMs) {
  const value = Number(waitMs);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_WAIT_MS;
  return Math.round(value);
}

/**
 * Take the slot, waiting up to `waitMs` for a live holder to release it.
 *
 * @returns {{ok:boolean, dir:string, holder:object|null, reason?:string, waitedMs:number}}
 */
function acquireSlot(options = {}) {
  const dir = slotDirFor(options);
  const waitMs = normalizeWait(options.waitMs);
  const pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.ppid;
  const record = {
    pid,
    batchId: nonEmpty(options.batchId) ? String(options.batchId).trim() : '',
    tree: nonEmpty(options.tree) ? String(options.tree).trim() : '',
    startedAtMs: Number.isFinite(Number(options.atMs)) ? Number(options.atMs) : Date.now(),
  };
  const startedAtMs = Date.now();
  const deadline = startedAtMs + waitMs;
  let announced = '';
  // The guard bounds the loop even if a pathological filesystem refuses every reclaim.
  for (let attempt = 0; attempt <= Math.ceil(waitMs / POLL_MS) + 16; attempt += 1) {
    if (tryClaim(dir, record)) return { ok: true, dir, holder: record, waitedMs: Date.now() - startedAtMs };
    const holder = readHolder(dir);
    if (holderStale(dir, holder, Date.now())) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        /* expected: a racing reclaimer may have removed it already; the next mkdir decides */
        return { ok: false, dir, holder, reason: 'reclaim_failed', waitedMs: Date.now() - startedAtMs };
      }
      continue;
    }
    if (Date.now() >= deadline) return { ok: false, dir, holder, reason: 'timeout', waitedMs: Date.now() - startedAtMs };
    const line = describeHolder(holder);
    if (line !== announced) {
      announced = line;
      process.stdout.write(`[program-gate-slot] waiting for the program batch gate: ${line}\n`);
    }
    sleepMs(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
  }
  return { ok: false, dir, holder: readHolder(dir), reason: 'timeout', waitedMs: Date.now() - startedAtMs };
}

/** Release the slot, but only when the holder is the caller (`--pid`): never another run's. */
function releaseSlot(options = {}) {
  const dir = slotDirFor(options);
  const pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.ppid;
  const holder = readHolder(dir);
  if (holder && Number.isInteger(holder.pid) && holder.pid !== pid) {
    return { released: false, reason: 'not_holder', holder };
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { released: true, holder };
}

/** Wait for the slot to be free (a stale holder counts as free: it is reclaimable). */
function waitFree(options = {}) {
  const dir = slotDirFor(options);
  const waitMs = normalizeWait(options.waitMs);
  const startedAtMs = Date.now();
  const deadline = startedAtMs + waitMs;
  let announced = '';
  for (let attempt = 0; attempt <= Math.ceil(waitMs / POLL_MS) + 16; attempt += 1) {
    const holder = readHolder(dir);
    if (holder === null && dirMtimeMs(dir) === null) return { free: true, holder: null, waitedMs: 0 };
    if (holderStale(dir, holder, Date.now())) return { free: true, holder, waitedMs: Date.now() - startedAtMs };
    if (Date.now() >= deadline) return { free: false, holder, waitedMs: Date.now() - startedAtMs };
    const line = describeHolder(holder);
    if (line !== announced) {
      announced = line;
      process.stdout.write(`[program-gate-slot] the program batch gate holds the machine slot: ${line}\n`);
    }
    sleepMs(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
  }
  return { free: false, holder: readHolder(dir), waitedMs: Date.now() - startedAtMs };
}

/** The batch id the integrator stamps on its own commit process, or ''. */
function batchIdFromEnv(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  return nonEmpty(source[BATCH_ENV]) ? String(source[BATCH_ENV]).trim() : '';
}

function parseArgs(argv) {
  const out = { unknown: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = index + 1 < argv.length ? argv[index + 1] : '';
    switch (arg) {
      case '--batch': out.batchId = value; index += 1; break;
      case '--tree': out.tree = value; index += 1; break;
      case '--dir': out.dir = value; index += 1; break;
      case '--pid': out.pid = Number(value); index += 1; break;
      case '--wait-ms': out.waitMs = Number(value); index += 1; break;
      case '--json': out.json = true; break;
      default: out.unknown = arg; break;
    }
  }
  return out;
}

function main(argv) {
  const op = argv[0];
  const args = parseArgs(argv.slice(1));
  if (args.unknown) {
    process.stderr.write(`[program-gate-slot] unknown argument: ${args.unknown}\n`);
    return 2;
  }
  if (op === 'batch-id') {
    const id = batchIdFromEnv();
    if (id) process.stdout.write(`${id}\n`);
    return 0;
  }
  if (op === 'acquire') {
    if (!nonEmpty(args.batchId)) {
      process.stderr.write('[program-gate-slot] acquire requires --batch <id>\n');
      return 2;
    }
    const result = acquireSlot(args);
    if (!result.ok) {
      process.stdout.write(`[program-gate-slot] slot busy (${result.reason}) after ${result.waitedMs}ms: ${describeHolder(result.holder)}\n`);
      return EXIT_TIMEOUT;
    }
    process.stdout.write(args.json
      ? `${JSON.stringify({ op, ...result })}\n`
      : `[program-gate-slot] acquired (batch=${result.holder.batchId} pid=${result.holder.pid} tree=${result.holder.tree})\n`);
    return 0;
  }
  if (op === 'release') {
    const result = releaseSlot(args);
    process.stdout.write(args.json
      ? `${JSON.stringify({ op, ...result })}\n`
      : `[program-gate-slot] ${result.released ? 'released' : `not released (${result.reason})`}\n`);
    return 0;
  }
  if (op === 'wait-free') {
    const result = waitFree(args);
    if (!result.free) {
      process.stdout.write(`[program-gate-slot] slot still held after ${result.waitedMs}ms: ${describeHolder(result.holder)}\n`);
      return EXIT_TIMEOUT;
    }
    process.stdout.write(args.json
      ? `${JSON.stringify({ op, ...result })}\n`
      : `[program-gate-slot] slot free${result.holder ? ` (reclaimed a stale holder: ${describeHolder(result.holder)})` : ''}\n`);
    return 0;
  }
  if (op === 'status') {
    const dir = slotDirFor(args);
    const holder = readHolder(dir);
    const stale = holderStale(dir, holder, Date.now());
    process.stdout.write(`${JSON.stringify({ op, dir, free: stale, holder, pidAlive: holder ? isPidAlive(holder.pid) : false })}\n`);
    return stale ? 0 : 1;
  }
  process.stderr.write('usage: program-gate-slot.js <batch-id|acquire|release|wait-free|status> [--batch id] [--tree t] [--dir d] [--pid n] [--wait-ms n] [--json]\n');
  return 2;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = {
  SLOT_DIRNAME, HOLDER_FILENAME, POLL_MS, HOLDER_GRACE_MS, DEFAULT_WAIT_MS, EXIT_TIMEOUT, BATCH_ENV,
  stateRoot, slotDirFor, holderPathFor, isPidAlive, readHolder, holderStale, describeHolder,
  acquireSlot, releaseSlot, waitFree, batchIdFromEnv, main,
};

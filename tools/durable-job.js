#!/usr/bin/env node
'use strict';

// The durable-job CLI:
//
//   node tools/durable-job.js start --name <slug> --deadline-ms N [--cwd DIR] [--out-dir DIR] -- cmd [args…]
//   node tools/durable-job.js status --dir <dir>
//   node tools/durable-job.js stop --dir <dir> [--outcome stopped|superseded] [--reason <text>]
//   node tools/durable-job.js _run --dir <dir> -- cmd [args…]        (internal)
//
// The opposite contract of tools/bounded.js: the job's lifetime belongs to the service manager
// (Linux: a transient systemd --user service with RuntimeMaxSec) or to its own detached process
// group (macOS / no user manager), never to the agent session that launched it. `start` prints one
// line and returns; the agent waits for the receipt file. No shell is ever involved: every argv is
// an array.
//
// `stop` is the one verb that ends somebody
// else's job: it records the request in <dir>/stop-request.json FIRST (so the job's own `_run`
// reports the requested outcome instead of a flat `signaled`), then signals — `systemctl --user stop
// <unit>` under the service manager, `SIGTERM` to the job's process group when detached — and waits
// at most STOP_WAIT_MS for receipt.json, writing one itself when the job cannot. Exit codes: 0 when
// the job stopped or had already finished (its receipt is printed), 2 on a usage error, 1 when it
// could not be stopped.
//
// A systemd-mode
// transient unit inherits the systemd --user MANAGER's environment, not the invoking shell's, so the
// nvm/`fnm` bin that carries the pinned runtime is silently lost -- `node` resolves to a non-pinned
// /usr/bin/node and `npx` to nothing, so a job could run under the wrong runtime.
// `start` therefore resolves the pinned runtime ONCE through tools/node-bin.sh (the single source of
// truth for `<repo-root>/.node-version`) and:
//   * launches `_run` under it in BOTH modes (one shared value, so systemd and detached cannot
//     disagree about which node the job runs under);
//   * PREPENDS its directory to the unit's PATH, so `command -v node` / `command -v npx` inside the
//     unit resolve to the pin even when the manager (or a minimal invoking shell) has neither.
// Only the runtime's directory and any `--env NAME=VALUE` the caller declares are forwarded into the
// unit -- never the caller's environment wholesale, and never by name (so nothing can be pulled out
// of the caller's environment and no value is persisted to job.json or a receipt).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { parseDuration, BOUNDED_MAX_MS } = require('./bounded');
const { resolveTarget, lowerOwnPriority } = require('./background-priority');
// `start --inhibit <scope[,scope]>`
// lets a job that reads the data dir declare it, so a restart that would interrupt it is held. The
// ONE registry client is packages/ctm/lib/restart-inhibitors.js; the hold is acquired by the
// JOB's own process (`_run`), never by the short-lived `start` CLI, so its holder liveness is truthful.
const inhibitors = require('../packages/ctm/lib/restart-inhibitors');

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
// an `--env` name must be a real POSIX environment identifier; a NAME that is not cannot be
// forwarded truthfully, and `PATH` is reserved because `start` pins the runtime on the unit's PATH.
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The non-owner / manager-less fallback PATH. Only reached when neither the pinned runtime nor the
// manager's own PATH can be read; the pinned directory is still prepended ahead of it when present.
const FALLBACK_PATH = '/usr/bin:/bin';
const KILL_GRACE_MS = 5000;
// how long `stop` waits for a receipt, and how often it looks. A CLI, not a test: it polls.
const STOP_WAIT_MS = 5000;
const STOP_POLL_MS = 100;
// The only two outcomes `stop` will write. Anything else is a usage error, never a guess.
const STOP_OUTCOMES = new Set(['stopped', 'superseded']);
const USAGE = [
  'usage: node tools/durable-job.js start --name <slug> --deadline-ms N [--cwd DIR] [--out-dir DIR] [--env NAME=VALUE]… [--inhibit <scope[,scope]>] -- cmd [args…]',
  '       node tools/durable-job.js status --dir <dir>',
  '       node tools/durable-job.js stop --dir <dir> [--outcome stopped|superseded] [--reason <text>]',
].join('\n');

// the file `_run` writes its acquired inhibitor id into, inside the job dir. A SEPARATE file
// (not job.json) because `start` writes job.json after spawning `_run` in the detached mode; a field
// `_run` added there could be clobbered by that later write. This is the id `status` reports.
const INHIBITOR_FILE = 'inhibitor.json';

function defaultOutDir(env = process.env) {
  const state = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME
    : path.join(os.homedir(), '.local', 'state');
  return path.join(state, 'ctm-memda', 'durable-jobs');
}

// one `--env NAME=VALUE` entry. The VALUE is typed by the caller -- never looked up by name
// in the caller's environment -- so the mechanism cannot be asked to forward a credential the caller
// did not explicitly write, and no value is persisted. Rejects: a missing/empty NAME, a non-identifier
// NAME, `PATH` (durable-job pins the runtime on the unit's PATH itself), and a NUL/newline in VALUE
// (systemd cannot carry either in an `Environment=` assignment).
function parseEnvSetting(raw) {
  const text = String(raw);
  const eq = text.indexOf('=');
  if (eq <= 0) return { error: `--env requires NAME=VALUE (got ${JSON.stringify(text)})` };
  const name = text.slice(0, eq);
  const value = text.slice(eq + 1);
  if (!ENV_NAME_RE.test(name)) return { error: `--env name ${JSON.stringify(name)} is not a valid environment identifier` };
  if (name === 'PATH') return { error: '--env must not set PATH: durable-job pins the runtime on PATH itself' };
  if (/[\0\n\r]/.test(value)) return { error: `--env ${name} value must not contain a NUL or newline` };
  return { entry: `${name}=${value}` };
}

function parseStartArgs(argv) {
  const flags = new Set(['--name', '--deadline-ms', '--cwd', '--out-dir', '--env', '--inhibit']);
  const values = new Map();
  const env = [];
  let command = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--') { command = argv.slice(i + 1).map(String); break; }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 2 ? arg.slice(0, eq) : arg;
    if (!flags.has(name)) return { error: `unknown argument ${arg}` };
    let value = eq > 2 ? arg.slice(eq + 1) : undefined;
    if (value === undefined) {
      i += 1;
      if (i >= argv.length) return { error: `${name} requires a value` };
      value = String(argv[i]);
    }
    if (name === '--env') { // repeatable: several declared settings, never "the whole environment"
      const parsed = parseEnvSetting(value);
      if (parsed.error) return { error: parsed.error };
      env.push(parsed.entry);
      continue;
    }
    if (name === '--inhibit') { // the scopes the job declares; validated against the registry's own set
      if (values.has(name)) return { error: `duplicate argument ${name}` };
      const scopes = String(value).split(',').map((token) => token.trim()).filter(Boolean);
      if (scopes.length === 0) return { error: '--inhibit requires <scope[,scope]>' };
      for (const scope of scopes) {
        if (!inhibitors.SCOPES.includes(scope)) return { error: `--inhibit unknown scope: ${scope} (known: ${inhibitors.SCOPES.join(', ')})` };
      }
      values.set(name, scopes);
      continue;
    }
    if (values.has(name)) return { error: `duplicate argument ${name}` };
    values.set(name, value);
  }
  if (command === null) return { error: 'missing -- before the command' };
  if (command.length === 0) return { error: 'empty command after --' };
  if (!values.has('--name')) return { error: 'missing required --name' };
  const name = values.get('--name');
  if (!NAME_RE.test(name)) return { error: `--name must match ${NAME_RE}` };
  if (!values.has('--deadline-ms')) return { error: 'missing required --deadline-ms' };
  const deadline = parseDuration('--deadline-ms', values.get('--deadline-ms'), BOUNDED_MAX_MS);
  if (deadline.error) return { error: deadline.error };
  return {
    name,
    deadlineMs: deadline.value,
    cwd: path.resolve(values.get('--cwd') || process.cwd()),
    outDir: path.resolve(values.get('--out-dir') || defaultOutDir()),
    env,
    inhibit: values.get('--inhibit') || null,
    command,
  };
}

function parseDirArgs(argv) {
  let dir = null;
  let command = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--') { command = argv.slice(i + 1).map(String); break; }
    if (arg === '--dir') { i += 1; dir = argv[i] === undefined ? null : path.resolve(String(argv[i])); continue; }
    if (arg.startsWith('--dir=')) { dir = path.resolve(arg.slice(6)); continue; }
    return { error: `unknown argument ${arg}` };
  }
  if (!dir) return { error: 'missing required --dir' };
  return { dir, command };
}

// `stop --dir <dir> [--outcome stopped|superseded] [--reason <text>]`. No `--` and no command:
// stop does not launch anything, it ends something.
function parseStopArgs(argv) {
  const flags = new Set(['--dir', '--outcome', '--reason']);
  const values = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--') return { error: 'stop takes no command' };
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 2 ? arg.slice(0, eq) : arg;
    if (!flags.has(name)) return { error: `unknown argument ${arg}` };
    if (values.has(name)) return { error: `duplicate argument ${name}` };
    let value = eq > 2 ? arg.slice(eq + 1) : undefined;
    if (value === undefined) {
      i += 1;
      if (i >= argv.length) return { error: `${name} requires a value` };
      value = String(argv[i]);
    }
    values.set(name, value);
  }
  if (!values.has('--dir')) return { error: 'missing required --dir' };
  const outcome = values.get('--outcome') || 'stopped';
  if (!STOP_OUTCOMES.has(outcome)) return { error: `--outcome must be one of ${[...STOP_OUTCOMES].join(', ')}` };
  return { dir: path.resolve(values.get('--dir')), outcome, reason: values.get('--reason') || null };
}

// A synchronous sleep, for the one place a CLI (not a test) has to wait: `stop` polling for the
// receipt. Atomics.wait blocks the thread without spinning, and takes no process, timer or handle.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* expected: a missing or half-written file reads as absent */ return null; }
}

// A usable user manager: `is-system-running` exits 0 (running) or prints `degraded` (non-zero).
function hasUserManager() {
  if (process.platform !== 'linux') return false;
  const probe = spawnSync('systemctl', ['--user', 'is-system-running'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  if (probe.error) return false;
  return probe.status === 0 || String(probe.stdout).trim() === 'degraded';
}

function chooseMode(env = process.env) {
  if (env.DURABLE_JOB_MODE === 'detached') return 'detached';
  if (env.DURABLE_JOB_MODE === 'systemd') return 'systemd';
  return hasUserManager() ? 'systemd' : 'detached';
}

// the pinned runtime for THIS application root, through tools/node-bin.sh -- the single source of
// truth for `<repo-root>/.node-version`, which prints the runtime's ABSOLUTE path and deliberately
// ignores ambient PATH (so a Homebrew/nvm repoint cannot select a wrong ABI). Returns null when the
// runtime cannot be established (non-zero exit -- a diagnostic on stderr -- or an unusable answer), and
// the caller then falls back to process.execPath, the node that is already running THIS code.
function resolveRuntimeNode({ spawnSync: spawnSyncImpl = spawnSync, script = path.join(__dirname, 'node-bin.sh') } = {}) {
  // Execute the resolver through its OWN shebang (execve): the script is committed executable and names
  // its interpreter itself, and a `bash <script>` here would be one more raw POSIX-shell literal the
  // platform-seam ratchet (lint/platform-seam.config.json pattern 11) forbids adding. A failure to exec
  // (e.g. a lost exec bit) is not fatal -- the caller falls back to process.execPath, the pre-existing
  // runtime -- so this never becomes a new hard failure mode.
  const out = spawnSyncImpl(script, [], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (out.error || out.status !== 0) return null;
  const resolved = String(out.stdout).trim();
  return resolved && path.isAbsolute(resolved) ? resolved : null;
}

// the manager's own PATH -- exactly what a transient unit inherits today. Reading it lets us
// PREPEND the pinned runtime directory while keeping every other tool an unrelated job relies on, so
// the environment contract for jobs that do not care about Node is preserved rather than replaced.
// Returns null when the manager environment cannot be read; the caller then uses FALLBACK_PATH.
function userManagerPath({ spawnSync: spawnSyncImpl = spawnSync } = {}) {
  try {
    const out = spawnSyncImpl('systemctl', ['--user', 'show-environment'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (out.error || out.status !== 0) return null;
    const line = String(out.stdout).split('\n').find((l) => l.startsWith('PATH='));
    return line ? line.slice('PATH='.length) : null;
  } catch { /* expected: an unreadable manager environment falls back to a minimal PATH */ return null; }
}

// PATH = the pinned runtime's own directory FIRST, then the base (manager/caller) PATH, de-duped.
// `command -v node` / `command -v npx` therefore resolve to the pin ahead of any non-pinned node.
function buildJobPath(runtimeNode, basePath) {
  const dirs = [];
  if (runtimeNode) dirs.push(path.dirname(runtimeNode));
  for (const dir of String(basePath || FALLBACK_PATH).split(':')) {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }
  return dirs.join(':');
}

// the registry root the invoking shell used must
// reach the job. A transient unit inherits the systemd --user MANAGER's environment, not the caller's,
// so `CTM_RESTART_INHIBITOR_DIR` set by the caller would otherwise be invisible to `_run` and the hold
// would land in a DIFFERENT registry than the one `tools/restart-inhibit.js list` reads. `start`
// therefore forwards the caller's own value into the unit, by value, through the SAME `--setenv`
// mechanism `--env` uses -- it is the one exception to "never read the caller's environment": it is a
// location, never a secret, and nothing else is ever pulled out of process.env by name.
//
// Returns the `NAME=VALUE` entry, or null when the caller did not set it (or set it to whitespace).
// A value carrying a NUL/newline cannot be carried in a systemd `Environment=` assignment, so it is
// REFUSED with one line rather than allowed to fail the whole launch.
function registryEnvEntry(env = process.env) {
  const raw = env ? env.CTM_RESTART_INHIBITOR_DIR : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const value = String(raw);
  if (/[\0\n\r]/.test(value)) {
    process.stderr.write('durable-job: CTM_RESTART_INHIBITOR_DIR ignored (a value with a NUL or newline cannot be forwarded)\n');
    return null;
  }
  return `CTM_RESTART_INHIBITOR_DIR=${value}`;
}

function systemdRunArgv({ unit, cwd, deadlineMs, dir, command, nodeBin = process.execPath, envEntries = [] }) {
  const log = path.join(dir, 'output.log');
  // a durable job's transient unit runs at nice 10 (CTM_BACKGROUND_NICE), set on
  // the UNIT because the manager, not `_run`, owns the unit's scheduling attributes; `_run` lowers
  // its own priority too (main below), which is what covers the detached mode that has no manager.
  // The target comes from the ONE resolver both spellings share, and `0` (disabled) emits no flag.
  const nice = resolveTarget();
  return [
    '--user', '--collect', '--quiet',
    `--unit=${unit}`,
    `--working-directory=${cwd}`,
    '-p', `RuntimeMaxSec=${Math.ceil(deadlineMs / 1000)}`,
    ...(nice > 0 ? ['-p', `Nice=${nice}`] : []),
    // run the pinned runtime EXPLICITLY and hand the unit only the declared, non-secret
    // entries (its PATH pin first). This is not a wholesale import of the caller's environment: the
    // list is built by `start`, never from `process.env`, and nothing here is persisted.
    ...envEntries.flatMap((entry) => ['--setenv', entry]),
    '-p', `StandardOutput=append:${log}`,
    '-p', `StandardError=append:${log}`,
    nodeBin, __filename, '_run', '--dir', dir, '--', ...command,
  ];
}

// `deps` mirrors `stop`'s injected seam: a test drives the systemd branch with a stub `systemd-run`
// (never a real unit) and an explicit `env`, so no case has to mutate process.env.
function start(argv, { spawnSync: spawnSyncImpl = spawnSync, env = process.env } = {}) {
  const plan = parseStartArgs(argv);
  if (plan.error) { process.stderr.write(`durable-job: ${plan.error}\n${USAGE}\n`); return 2; }
  const startedAtMs = Date.now();
  const dir = path.join(plan.outDir, `${plan.name}-${startedAtMs}`);
  const receipt = path.join(dir, 'receipt.json');
  const mode = chooseMode(env);
  const unit = mode === 'systemd' ? `ctm-job-${plan.name}-${startedAtMs}` : null;
  // resolve the pinned runtime ONCE and use it as the launcher in BOTH modes, so the systemd
  // and detached paths cannot disagree about which node `_run` (and therefore the job) runs under.
  // `process.execPath` is the fallback, never a second source of truth.
  const nodeBin = resolveRuntimeNode() || process.execPath;
  const job = {
    schema: 1, name: plan.name, command: plan.command, cwd: plan.cwd, deadlineMs: plan.deadlineMs,
    startedAt: new Date(startedAtMs).toISOString(), mode, unit, pid: null, host: os.hostname(),
    // the scopes `_run` declares for the job (or null). Recorded here rather than on `_run`'s
    // argv so both modes carry it identically and `_run` reads one file it already opens.
    inhibit: plan.inhibit,
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(path.join(dir, 'job.json'), job);
    const logPath = path.join(dir, 'output.log');
    let pid = null;
    if (mode === 'systemd') {
      // the unit's PATH pins the runtime ahead of the manager's own PATH, and the caller's
      // `--env NAME=VALUE` settings are forwarded by value -- nothing is read out of process.env.
      // The caller's registry root rides along as the one exception, so `_run` acquires in
      // the same registry this shell reads. An explicit `--env CTM_RESTART_INHIBITOR_DIR=…` comes
      // LAST and therefore wins, systemd applying later `--setenv` assignments over earlier ones.
      const registryEntry = registryEnvEntry(env);
      const envEntries = [
        `PATH=${buildJobPath(nodeBin, userManagerPath())}`,
        ...(registryEntry ? [registryEntry] : []),
        ...plan.env,
      ];
      const out = spawnSyncImpl('systemd-run', systemdRunArgv({ unit, cwd: plan.cwd, deadlineMs: plan.deadlineMs, dir, command: plan.command, nodeBin, envEntries }),
        { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
      if (out.error || out.status !== 0) {
        process.stderr.write(`durable-job: systemd-run failed: ${out.error ? out.error.message : String(out.stderr).trim()}\n`);
        return 1;
      }
    } else {
      const fd = fs.openSync(logPath, 'a');
      try {
        // The detached path inherits the caller's environment by default (the pre-existing contract);
        // we only prepend the pinned directory to PATH and overlay the caller's declared settings, so
        // the two modes agree on the runtime without importing anything the caller did not declare.
        const childEnv = { ...env, PATH: buildJobPath(nodeBin, env.PATH) };
        for (const entry of plan.env) {
          const eq = entry.indexOf('=');
          childEnv[entry.slice(0, eq)] = entry.slice(eq + 1);
        }
        const child = spawn(nodeBin, [__filename, '_run', '--dir', dir, '--', ...plan.command],
          { detached: true, cwd: plan.cwd, stdio: ['ignore', fd, fd], env: childEnv });
        child.on('error', () => { /* expected: a spawn failure leaves child.pid undefined, reported below as 'spawn failed' */ });
        child.unref();
        pid = child.pid || null;
      } finally { fs.closeSync(fd); }
      if (pid === null) { process.stderr.write('durable-job: spawn failed\n'); return 1; }
      writeJsonAtomic(path.join(dir, 'job.json'), { ...job, pid });
    }
    process.stdout.write(`DURABLE_JOB dir=${dir} receipt=${receipt} unit=${unit || '-'} pid=${pid === null ? '-' : pid}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`durable-job: launch failed: ${error.message}\n`);
    return 1;
  }
}

// Acquire the hold `--inhibit <scope[,scope]>` declared, owned by THIS process (the job's
// wrapper `_run`, whose lifetime is the job's), holdMs = the job's own --deadline-ms capped at the
// registry's 24 h maximum. Returns `null` when the job declared no scopes, `{ error }` when the
// registry refused (the caller reports it and runs on), or `{ id, release }` on success. `release` is
// idempotent and removes the recorded id file; a SIGKILL that skips it is read stale by the
// registry's holder-exit rule, since the holder pid is gone.
function acquireJobInhibitor({ dir, scopes, deadlineMs, name }) {
  if (!Array.isArray(scopes) || scopes.length === 0) return null;
  const registryDir = inhibitors.registryDir({ env: process.env });
  const holdMs = Number.isSafeInteger(deadlineMs) && deadlineMs > 0
    ? Math.min(deadlineMs, inhibitors.MAX_HOLD_MS)
    : inhibitors.DEFAULT_HOLD_MS;
  let entry;
  try {
    entry = inhibitors.acquire({ scopes, reason: `durable-job: ${name || 'job'}`, holdMs, dir: registryDir });
  } catch (error) {
    return { error: (error && error.message) || String(error) };
  }
  try {
    writeJsonAtomic(path.join(dir, INHIBITOR_FILE), { id: entry.id, scopes: entry.scopes });
  } catch (error) {
    // The hold is real even if the id file could not be written: report the record failure (status
    // then shows no id) but keep the hold, which is the half that a restart door reads.
    process.stderr.write(`durable-job: inhibitor record failed: ${(error && error.message) || error}\n`);
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { inhibitors.release(entry.id, { holder: entry.holder, dir: registryDir }); }
    catch { /* expected: a release is best-effort -- a leftover entry reads stale via holder_exit */ }
    try { fs.rmSync(path.join(dir, INHIBITOR_FILE), { force: true }); }
    catch { /* expected: the id file may already be gone */ }
  };
  return { id: entry.id, entry, release };
}

function runJob(argv) {
  const args = parseDirArgs(argv);
  if (args.error || !args.command || !args.command.length) {
    process.stderr.write(`durable-job: _run: ${args.error || 'missing -- command'}\n`);
    return Promise.resolve(2);
  }
  const job = readJson(path.join(args.dir, 'job.json')) || {};
  const startedAt = new Date();
  const enforce = job.mode === 'detached' && Number.isSafeInteger(job.deadlineMs);
  // the JOB's own process declares the hold `start --inhibit` asked for, BEFORE the command is
  // spawned, so the holder is a process whose lifetime is the job's (its liveness is truthful) and the
  // hold is released the moment the job ends. An acquire failure is REPORTED on one line and the job
  // runs regardless -- a declared job must never fail to start over its own announcement.
  const inhibitor = acquireJobInhibitor({ dir: args.dir, scopes: job.inhibit, deadlineMs: job.deadlineMs, name: job.name });
  if (inhibitor && inhibitor.error) process.stderr.write(`durable-job: inhibitor unavailable: ${inhibitor.error}\n`);
  const releaseInhibitor = () => { if (inhibitor && inhibitor.release) inhibitor.release(); };
  // The backstop for an exit that does not pass through `finish` (a `process.exit` from `main`); the
  // release is idempotent, so the explicit calls below and this hook never fight.
  process.on('exit', releaseInhibitor);
  return new Promise((resolve) => {
    let deadlineHit = false;
    let timers = [];
    let finished = false;
    // The ONE terminal-receipt writer, shared by the normal exit path (`finish` below) and the
    // service-manager kill path further down, so a killed night and a completed one agree on shape.
    const writeTerminalReceipt = (fields) => {
      // `stop` writes stop-request.json BEFORE it signals, so a job it ends reports the
      // REQUESTED outcome (e.g. `superseded`) and the request's reason instead of the flat
      // `signaled` the signal alone would produce. Reading it here — rather than letting `stop`
      // rewrite the receipt afterwards — is what makes that outcome race-free.
      const request = readJson(path.join(args.dir, 'stop-request.json'));
      writeJsonAtomic(path.join(args.dir, 'receipt.json'), {
        schema: 1, name: job.name || null, command: args.command, cwd: job.cwd || process.cwd(),
        startedAt: startedAt.toISOString(), endedAt: new Date().toISOString(),
        exitCode: null, signal: null, ...fields,
        ...(request ? { outcome: request.outcome, reason: request.reason === undefined ? null : request.reason } : {}),
        host: os.hostname(),
      });
    };
    const finish = (fields) => {
      if (finished) return;
      finished = true;
      timers.forEach(clearTimeout);
      writeTerminalReceipt(fields);
      releaseInhibitor();
      resolve(0);
    };
    const child = spawn(args.command[0], args.command.slice(1), { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
    const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* expected: the group already exited */ } };
    child.on('error', (error) => finish({ outcome: 'spawn_error', error: error.message, exitCode: error.code === 'ENOENT' ? 127 : 126 }));
    child.on('close', (code, signal) => {
      killGroup('SIGKILL'); // reap stragglers of the job's own group
      finish({ outcome: deadlineHit ? 'deadline' : (signal ? 'signaled' : 'exited'), exitCode: code, signal });
    });
    // Under the service manager a signal to _run means the unit was stopped or hit RuntimeMaxSec.
    // That signal IS how a systemd-mode deadline manifests (`enforce` above only arms the detached
    // path -- systemd owns this job's lifetime), so it must leave the same terminal verdict the
    // detached deadline path leaves. Record it through the one receipt writer, then keep the
    // existing 500 ms group reap and signal-derived exit. `finished` is set first so the `close`
    // handler above cannot overwrite this verdict with a flat `signaled`; the writer still reads
    // stop-request.json, so an intentional `stop` reports its own outcome/reason, not `deadline`.
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      process.on(sig, () => {
        killGroup(sig);
        if (job.mode === 'systemd') {
          finished = true;
          timers.forEach(clearTimeout);
          writeTerminalReceipt({ outcome: 'deadline', signal: sig, exitCode: null });
          releaseInhibitor();
          setTimeout(() => { killGroup('SIGKILL'); resolve(128 + (os.constants.signals[sig] || 15)); }, 500);
        }
      });
    }
    if (enforce) {
      timers.push(setTimeout(() => {
        deadlineHit = true;
        killGroup('SIGTERM');
        timers.push(setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS));
      }, job.deadlineMs));
    }
  });
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function status(argv) {
  const args = parseDirArgs(argv);
  if (args.error) { process.stderr.write(`durable-job: ${args.error}\n${USAGE}\n`); return 2; }
  const job = readJson(path.join(args.dir, 'job.json'));
  if (!job) { process.stderr.write(`durable-job: no job.json in ${args.dir}\n`); return 1; }
  const receipt = readJson(path.join(args.dir, 'receipt.json'));
  const unit = job.unit || null;
  let state;
  let detail = {};
  if (receipt) state = 'done';
  else if (unit) {
    const show = spawnSync('systemctl', ['--user', 'show', unit, '-p', 'ActiveState', '-p', 'Result'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const props = Object.fromEntries(String(show.stdout || '').split('\n').filter(Boolean).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
    state = props.ActiveState === 'active' || props.ActiveState === 'activating' || props.ActiveState === 'deactivating' ? 'running' : 'lost';
    detail = { activeState: props.ActiveState || null, result: props.Result || null };
  } else state = pidAlive(job.pid) ? 'running' : 'lost';
  // the inhibitor id the job's own process recorded, so a reader can match the job to the hold.
  // It is gone once the job released (removed on release), so a finished job reports `null`.
  const inhibitor = readJson(path.join(args.dir, INHIBITOR_FILE));
  process.stdout.write(`${JSON.stringify({ state, receipt, unit, inhibitor: inhibitor ? inhibitor.id : null, ...detail })}\n`);
  return 0;
}

// end somebody else's job. The request is recorded first (see `runJob#finish`), then the job
// is signalled, then this waits at most `waitMs` for a receipt — and writes one itself when the job
// cannot, so a `stop`ped job is never left without a record. `spawnSync`/`sleep` are seams: a test
// injects the service manager and takes the polling delay out of the run time. Never a real
// `systemctl` in a test, and never a signal to a group this process does not own.
function stop(argv, { spawnSync: spawnSyncImpl = spawnSync, sleep = sleepSync, waitMs = STOP_WAIT_MS, pollMs = STOP_POLL_MS } = {}) {
  const plan = parseStopArgs(argv);
  if (plan.error) { process.stderr.write(`durable-job: ${plan.error}\n${USAGE}\n`); return 2; }
  const job = readJson(path.join(plan.dir, 'job.json'));
  if (!job) { process.stderr.write(`durable-job: no job.json in ${plan.dir}\n`); return 1; }
  const receiptFile = path.join(plan.dir, 'receipt.json');
  // Already finished: there is nothing to signal and the receipt is the honest answer.
  const done = readJson(receiptFile);
  if (done) { process.stdout.write(`${JSON.stringify(done)}\n`); return 0; }
  writeJsonAtomic(path.join(plan.dir, 'stop-request.json'), {
    outcome: plan.outcome, reason: plan.reason, requestedAt: new Date().toISOString(),
  });
  if (job.mode === 'systemd') {
    if (!job.unit) { process.stderr.write(`durable-job: job.json in ${plan.dir} names no systemd unit\n`); return 1; }
    const out = spawnSyncImpl('systemctl', ['--user', 'stop', job.unit], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
    if (out.error || out.status !== 0) {
      process.stderr.write(`durable-job: systemctl --user stop ${job.unit} failed: ${out.error ? out.error.message : String(out.stderr).trim()}\n`);
      return 1;
    }
  } else {
    // `_run` is spawned detached and so leads its own group; its own SIGTERM handler forwards the
    // signal to the command's group. A missing/invalid pid is refused rather than negated: -0 would
    // signal THIS process's group.
    if (!Number.isSafeInteger(job.pid) || job.pid < 2) { process.stderr.write(`durable-job: job.json in ${plan.dir} names no usable pid\n`); return 1; }
    try {
      process.kill(-job.pid, 'SIGTERM');
    } catch (error) {
      /* expected: ESRCH — the job exited between the receipt read above and this signal, so the stop
         is already true. Every other failure is REPORTED to the caller, never swallowed. */
      if (error.code !== 'ESRCH') {
        process.stderr.write(`durable-job: cannot signal process group ${job.pid}: ${error.message}\n`);
        return 1;
      }
    }
  }
  const attempts = Math.max(1, Math.ceil(waitMs / pollMs));
  for (let i = 0; i < attempts && !fs.existsSync(receiptFile); i += 1) sleep(pollMs);
  const appeared = readJson(receiptFile);
  // A receipt that appeared is KEPT — its own evidence — with only the outcome (and the reason, when
  // one was given) made the requested one.
  const final = appeared
    ? { ...appeared, outcome: plan.outcome, ...(plan.reason === null ? {} : { reason: plan.reason }) }
    : {
      schema: 1, name: job.name || null, command: job.command || null, cwd: job.cwd || null,
      startedAt: job.startedAt || null, endedAt: new Date().toISOString(), exitCode: null,
      signal: 'SIGTERM', outcome: plan.outcome, reason: plan.reason, host: os.hostname(),
    };
  writeJsonAtomic(receiptFile, final);
  process.stdout.write(`${JSON.stringify(final)}\n`);
  return 0;
}

async function main(argv = process.argv.slice(2)) {
  // every durable-job CLI path -- `_run` in the detached mode this file spawns
  // AND a directly-invoked `_run` -- lowers its own OS priority before it spawns the job, so the
  // job's whole group inherits it and CTM's main thread wins the CPU on a loaded box. The systemd
  // mode gets the same value on the unit (`systemdRunArgv` above), so the two modes cannot differ.
  // Non-throwing, never raises priority (tools/background-priority.js).
  lowerOwnPriority();
  const [sub, ...rest] = argv;
  if (sub === 'start') return start(rest);
  if (sub === 'status') return status(rest);
  if (sub === 'stop') return stop(rest);
  if (sub === '_run') return runJob(rest);
  process.stderr.write(`durable-job: unknown subcommand ${sub === undefined ? '(none)' : sub}\n${USAGE}\n`);
  return 2;
}

if (require.main === module) {
  main().then((code) => { process.exit(code); }, (error) => { process.stderr.write(`durable-job: ${error?.message || error}\n`); process.exit(70); });
}

module.exports = { main, start, parseStartArgs, parseStopArgs, systemdRunArgv, defaultOutDir, NAME_RE, stop, STOP_OUTCOMES, STOP_WAIT_MS, resolveRuntimeNode, userManagerPath, buildJobPath, parseEnvSetting, registryEnvEntry, ENV_NAME_RE, FALLBACK_PATH, INHIBITOR_FILE };

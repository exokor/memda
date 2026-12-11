'use strict';

// ONE place owns "a checkout's processes are stopped": this module holds the
// list and the stop routine; the switch and the migrator's quiesce both call `stopCheckout` and refuse
// when it is missing or says not stopped (fail closed, the live-writes.js pattern).
//
// Why it exists: the WORKER processes a checkout's CTM starts outside its own service -- the session-host
// pools and the agent's MCP gateway. On linux each runs in its own transient systemd scope (measured on a
// live machine: `ctm-host-pool-<pid>.scope`, `ctm-host-mcp-gateway-<pid>.scope`, named by
// packages/ctm/lib/systemd-scope.js, not in the service's cgroup), so stopping the service leaves
// them running; the same two were seen to outlive the new service's stop. Left running they write into
// the data home after a snapshot and keep a port.
//
// "Stopped" (stopCheckout's `stopped: true`) means all three:
//   1. no WORKER of the checkout runs, nor any process sharing a worker's own scope, nor a descendant
//      of either (SIGTERM, then SIGKILL after the budget; survivors are listed);
//   2. the service port is free (when a port is given);
//   3. no RESIDENT: no other process has its cwd inside the checkout (reported, never signalled -- a
//      shell or a runner is the caller's to close; with `residents: false` this is skipped).
//
// A worker is matched narrowly: a process one of whose arguments is a `.js`/`.cjs` file inside a
// `workers/` directory of THAT checkout. Paths under a dot-directory of the checkout (its `.worktrees/`
// and `.claude/worktrees/` hold other checkouts' gates and agents) never match, for workers or residents.
// The caller itself and every ancestor of it are never signalled and never count as residents.
//
// A "legacy-tree process" is the WIDER identity the switch stops before it migrates (root cause: a
// process whose argv names the legacy checkout or home outside `workers/`, with its cwd elsewhere, was
// never stopped and kept deleting files under the source's data dir while the switch ran). It is one
// whose argv holds an ABSOLUTE path, resolved with `path.resolve` (never a substring: `/srv/co-other/x.js`
// is not inside `/srv/co`), that lands inside the legacy checkout (dot-directories excluded, the same
// `insideCheckout` rule) or inside the legacy home (the migrator's `--from`). Its own `-<pid>.scope`
// members and its descendants join the stop set; a shared cgroup never does.
//
// Two things are NEVER signalled and never stopped, beyond the caller's own chain: on Linux, every
// process in the caller's OWN cgroup (the harness/shell the switch runs under can share a scope with
// processes that merely name the tree). Cgroup paths are compared EXACTLY, never by prefix. And if the
// CALLER's own chain is itself a legacy-tree process, the routine refuses before signalling anything:
// the switch was started from inside the tree it must stop.

const nodeChild = require('node:child_process');
const nodeFs = require('node:fs');
const nodeNet = require('node:net');
const nodePath = require('node:path');

// The service kit's own resolver: "which node does the unit run" has ONE owner (service-unit.js
// resolveNodeBin), and the switch's preflight (resolveServiceNodeBin) borrows it rather than spelling a
// second order of its own. No cycle: service-unit.js does not reach this module.
const serviceUnit = require('../service-unit');
// The platform seam owns "this process's user id" (packages/shared/platform/secure-fs.js), so no POSIX
// primitive is called raw here (platform-seam-lint pattern 4). No cycle: it reaches nothing in packages/installer.
const { currentUserKeySync } = require('../../../shared/platform/secure-fs.js');
// The checkout .env plan (and its `--backup-env` refusal) is shared with the switch's
// preflight, so both it and the env step read one definition. The plan itself is pure (env-step.js).
const { CURRENT, LEGACY, renameSpelling } = require('../brand');
const { createMaps } = require('../migrate/maps');
const { planEnv } = require('./env-step');

const DEFAULT_STOP_MS = 5_000;
const DEFAULT_PORT_WAIT_MS = 30_000;
const KILL_GRACE_MS = 1_000;
const POLL_MS = 100;
const PORT_POLL_MS = 500;

function readProc(pid, name) {
  try {
    return nodeFs.readFileSync(`/proc/${pid}/${name}`, 'utf8');
  } catch (error) {
    return null; // expected: the process exited, or it is another user's
  }
}

function procCwd(pid) {
  try {
    return nodeFs.readlinkSync(`/proc/${pid}/cwd`);
  } catch (error) {
    return null; // expected: the process exited, or it is another user's
  }
}

// `/proc/<pid>/stat` field 4, read after the LAST ')' so a command name holding ') ' cannot shift it.
function procPpid(stat) {
  if (!stat) return null;
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) ? ppid : null;
}

// macOS: every process's cwd from one `lsof` call (`p<pid>` then `n<path>` lines). lsof exits 1 when it
// could not read some processes; its output for the rest is still exact. macOS ships lsof in /usr/sbin,
// which a minimal PATH (`/usr/bin:/bin`, the cutover sandbox's) leaves out, so it is called by its
// absolute path when it is there. `-b -w`: skip the kernel calls that can block (stat/readlink on a
// stuck mount or process held one plain scan past 20 s on a loaded host, past the caller's 30 s budget)
// and their warnings; the cwd names come from the process table either way.
const DARWIN_LSOF = '/usr/sbin/lsof';
function darwinCwds(run) {
  const lsof = nodeFs.existsSync(DARWIN_LSOF) ? DARWIN_LSOF : nodePath.basename(DARWIN_LSOF);   // else by name on PATH
  const res = run(lsof, ['-b', '-w', '-a', '-d', 'cwd', '-F', 'pn'], { encoding: 'utf8' });
  const text = String((res && res.stdout) || '');
  if (!text) throw new Error(`lsof listed no working directories (${res && res.status})`);
  const out = new Map();
  let pid = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid !== null) out.set(pid, line.slice(1));
  }
  return out;
}

// Every process as { pid, ppid, argv, cwd, cgroup }. Linux reads /proc; elsewhere `ps` (arguments split
// on whitespace, which is exact for the node + script paths matched here) and, with `cwd: true`, lsof.
// `run` defaults to the real spawnSync: a caller with no seam (the switch's own ctx on a real host) used
// to reach `ps` through an undefined runner on macOS ("run is not a function"); /proc never needed it.
function listProcesses({ run = nodeChild.spawnSync, cwd = false } = {}) {
  if (nodeFs.existsSync('/proc/self/cmdline')) {
    const out = [];
    for (const name of nodeFs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const cmdline = readProc(name, 'cmdline');
      if (cmdline === null) continue;
      out.push({
        pid: Number(name),
        ppid: procPpid(readProc(name, 'stat')),
        argv: cmdline.split('\0').filter(Boolean),
        cwd: cwd ? procCwd(name) : null,
        cgroup: readProc(name, 'cgroup'),
      });
    }
    return out;
  }
  const ps = run('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' });
  if (!ps || ps.status !== 0) throw new Error(`ps failed (${ps && ps.status})`);
  const cwds = cwd ? darwinCwds(run) : new Map();
  return String(ps.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const [pid, ppid, ...argv] = line.split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid), argv, cwd: cwds.get(Number(pid)) || null, cgroup: null };
  });
}

// The path relative to `root`, or null when it is not inside it or sits under a dot-directory of it.
function insideCheckout(file, root) {
  if (typeof file !== 'string' || !root) return null;
  if (file === root) return '';
  const prefix = root.endsWith(nodePath.sep) ? root : `${root}${nodePath.sep}`;
  if (!file.startsWith(prefix)) return null;
  const rel = file.slice(prefix.length);
  return rel.split(nodePath.sep)[0].startsWith('.') ? null : rel;
}

function isWorkerOf(arg, root) {
  const rel = insideCheckout(arg, root);
  if (!rel || !/\.c?js$/.test(arg)) return false;
  const parts = rel.split(nodePath.sep);
  return parts.length > 1 && parts.slice(0, -1).includes('workers');
}

function helperProcesses(processes, root, selfPid = process.pid) {
  return processes.filter(({ pid, argv }) => pid !== selfPid && argv.some((arg) => isWorkerOf(arg, root)));
}

// Which root a process's argument names, "checkout" or "home", or null: an ABSOLUTE path, resolved
// with path.resolve, inside one of the two legacy roots. Never a substring and never a process name.
function treeRole(arg, { root, home } = {}) {
  if (typeof arg !== 'string' || !nodePath.isAbsolute(arg)) return null;
  const file = nodePath.resolve(arg);
  if (root && insideCheckout(file, root) !== null) return 'checkout';
  if (home && insideCheckout(file, home) !== null) return 'home';
  return null;
}

// Every process whose argv names a path in the legacy tree (checkout or home).
function treeProcesses(processes, roots = {}) {
  return processes.filter(({ argv }) => Array.isArray(argv) && argv.some((arg) => treeRole(arg, roots)));
}

// The caller's OWN cgroup (the process table carries it on Linux too). `ctx.selfCgroup` is the test
// seam; otherwise the caller's own listed entry answers, and `readProc('self', 'cgroup')` is the
// fallback for a caller whose entry is not in the table (null off Linux).
function readProcSelfCgroup() {
  const text = readProc('self', 'cgroup');
  if (!text) return null;
  const line = text.split('\n').find((entry) => entry.startsWith('0::')) || '';
  return line.slice(line.lastIndexOf(':') + 1).trim() || null;
}

function callerCgroup(processes, selfPid, ctx = {}) {
  if (typeof ctx.selfCgroup === 'string') return ctx.selfCgroup;
  const self = processes.find((proc) => proc.pid === selfPid);
  return (self && cgroupOf(self)) || readProcSelfCgroup();
}

// The caller's chain plus every process sharing the caller's own cgroup (exact match). These are never
// signalled: the switch's own harness, not the checkout's workers.
function spared(processes, selfPid, ctx = {}) {
  const out = selfChain(processes, selfPid);
  const selfCg = callerCgroup(processes, selfPid, ctx);
  if (selfCg) for (const proc of processes) if (cgroupOf(proc) === selfCg) out.add(proc.pid);
  return out;
}

// The caller's chain member that is itself a legacy-tree process, or null. { pid, role } names it
// without exposing the argv.
function callerTreeMatch(processes, selfPid, roots = {}) {
  const chain = selfChain(processes, selfPid);
  for (const proc of processes) {
    if (!chain.has(proc.pid) || !Array.isArray(proc.argv)) continue;
    for (const arg of proc.argv) {
      const role = treeRole(arg, roots);
      if (role) return { pid: proc.pid, role };
    }
  }
  return null;
}

// The caller and its ancestors: never signalled, never a resident.
function selfChain(processes, selfPid) {
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
  const chain = new Set([selfPid]);
  for (let proc = byPid.get(selfPid); proc && Number.isInteger(proc.ppid) && proc.ppid > 0 && !chain.has(proc.ppid);) {
    chain.add(proc.ppid);
    proc = byPid.get(proc.ppid);
  }
  return chain;
}

// The cgroup path of a worker's OWN scope (`...-<its pid>.scope`), or null when it runs in some shared
// cgroup -- a service's, a terminal's -- whose other members are not the checkout's to stop.
function ownScope({ pid, cgroup }) {
  if (!cgroup) return null;
  const line = cgroup.split('\n').find((entry) => entry.startsWith('0::')) || cgroup.split('\n')[0] || '';
  const group = line.slice(line.lastIndexOf(':') + 1).trim();
  return group.endsWith(`-${pid}.scope`) ? group : null;
}

function cgroupOf({ cgroup }) {
  if (!cgroup) return null;
  const line = cgroup.split('\n').find((entry) => entry.startsWith('0::')) || cgroup.split('\n')[0] || '';
  return line.slice(line.lastIndexOf(':') + 1).trim();
}

// Workers, legacy-tree processes, their own scopes' members and every descendant of those, minus the
// caller's chain and cgroup.
function stopTargets(processes, root, selfPid, { home = null, ctx = {} } = {}) {
  const chain = spared(processes, selfPid, ctx);
  const picked = new Map();
  const add = (proc, why) => { if (proc && !chain.has(proc.pid) && !picked.has(proc.pid)) picked.set(proc.pid, { ...proc, why }); };
  for (const proc of helperProcesses(processes, root, selfPid)) add(proc, 'worker');
  for (const proc of treeProcesses(processes, { root, home })) add(proc, 'tree');
  const scopes = new Set([...picked.values()].map(ownScope).filter(Boolean));
  for (const proc of processes) if (scopes.has(cgroupOf(proc))) add(proc, 'scope');
  for (let grew = true; grew;) {
    grew = false;
    for (const proc of processes) {
      if (!picked.has(proc.pid) && !chain.has(proc.pid) && picked.has(proc.ppid)) {
        picked.set(proc.pid, { ...proc, why: 'descendant' });
        grew = true;
      }
    }
  }
  return [...picked.values()];
}

function defaultSignal(pid, signal) {
  process.kill(pid, signal);
}

function alive(signal, pid) {
  try {
    signal(pid, 0);
    return true;
  } catch (error) {
    return false; // expected: ESRCH, the process is gone
  }
}

async function waitGone(ctx, pids, budgetMs) {
  const deadline = Date.now() + budgetMs;
  let left = pids.filter((pid) => alive(ctx.signal, pid));
  while (left.length && Date.now() < deadline) {
    await ctx.sleep(POLL_MS);
    left = left.filter((pid) => alive(ctx.signal, pid));
  }
  return left;
}

function send(ctx, pids, signal) {
  for (const pid of pids) {
    try {
      ctx.signal(pid, signal);
    } catch (error) {
      // expected: the process exited after it was listed
    }
  }
}

// SIGTERM, then SIGKILL what is left after the budget; returns the pids still alive.
async function terminate(ctx, pids) {
  const local = { signal: ctx.signal || defaultSignal, sleep: ctx.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))) };
  send(local, pids, 'SIGTERM');
  let left = await waitGone(local, pids, Number.isInteger(ctx.helperStopMs) ? ctx.helperStopMs : DEFAULT_STOP_MS);
  if (left.length) {
    send(local, left, 'SIGKILL');
    left = await waitGone(local, left, KILL_GRACE_MS);
  }
  return left;
}

const describe = ({ pid, argv, why, cwd }) => ({ pid, command: argv.join(' ').slice(0, 300), ...(why ? { why } : {}), ...(cwd ? { cwd } : {}) });

function lister(ctx) {
  return ctx.listProcesses || ((options = {}) => listProcesses({ run: ctx.run, ...options }));
}

// Stop the checkout's workers only (no port, no residents). Returns { root, found, survivors }; a dry
// run only lists. Kept for the switch's start/rollback callers; stopCheckout is the full definition.
async function stopCheckoutHelpers(ctx, root) {
  if (!root) return { root, found: [], survivors: [] };
  const selfPid = Number.isInteger(ctx.selfPid) ? ctx.selfPid : process.pid;
  const found = stopTargets(lister(ctx)(), root, selfPid, { ctx });
  const record = { root, found: found.map(describe), survivors: [] };
  if (ctx.dryRun || found.length === 0) return record;
  record.survivors = await terminate(ctx, found.map(({ pid }) => pid));
  return record;
}

function probePortFree(port) {
  return new Promise((resolve) => {
    const server = nodeNet.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function waitPort(ctx, port) {
  const isFree = ctx.isPortFree || probePortFree;
  const sleep = ctx.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + (Number.isInteger(ctx.portWaitMs) ? ctx.portWaitMs : DEFAULT_PORT_WAIT_MS);
  for (;;) {
    if (await isFree(port)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(PORT_POLL_MS);
  }
}

// ---- waiting for a service to answer --------------------------------------------------------------
//
// A first boot rebuilds its conversation store and can take minutes to answer, so a budget that is too
// short rolls a healthy machine back. The default budget is 20 minutes, comfortably above a first boot;
// a machine still not answering after that is a real failure the operator must see. Progress goes
// through `ctx.log` at most once per 30 s, so a long first boot is visibly still running rather than
// looking hung.
// `ctx.verifyTimeoutMs` (milliseconds) stays the seam; `ctx.nowMs` is the optional clock seam a test
// uses to reach the deadline without waiting for it.
const DEFAULT_VERIFY_TIMEOUT_MS = 20 * 60 * 1000;
// The override's name, spelled through the brand helper the codebase uses for env names (brand.js
// renameSpelling), so the export renames it with everything else: MEMDA_* in tools, MEMDA_* in the
// export. Never hard-code the brand.
const VERIFY_TIMEOUT_ENV = renameSpelling('MEMDA_SWITCH_VERIFY_TIMEOUT_MS', LEGACY.spellings, CURRENT.spellings);
const VERIFY_PROGRESS_MS = 30 * 1000;
const VERIFY_POLL_MS = 1_000;

/**
 * Poll `sample()` until `ok(sample())` or the verify deadline passes, and return the last sample. The
 * caller decides what a sample means (a health pair, one status code); `label` names what is waited for
 * in the progress lines, and is never a host or a user.
 */
async function waitForAnswer({ sample, ok, ctx, label }) {
  const clock = typeof ctx.nowMs === 'function' ? ctx.nowMs : Date.now;
  const budget = Number.isInteger(ctx.verifyTimeoutMs) ? ctx.verifyTimeoutMs : DEFAULT_VERIFY_TIMEOUT_MS;
  const started = clock();
  const deadline = started + budget;
  const sleep = ctx.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let loggedAt = started;
  let last = await sample();
  while (!ok(last) && clock() < deadline) {
    await sleep(VERIFY_POLL_MS);
    last = await sample();
    const at = clock();
    if (typeof ctx.log === 'function' && at - loggedAt >= VERIFY_PROGRESS_MS) {
      loggedAt = at;
      ctx.log(`still waiting for ${label} after ${Math.round((at - started) / 1000)}s (up to ${Math.round(budget / 1000)}s)`);
    }
  }
  return last;
}

// True iff `file` exists and can be executed. A filesystem seam without `accessSync` (or without
// `constants`) is checked for existence only -- the seam is the caller's.
function isExecutableFile(file, fsImpl = nodeFs) {
  try {
    if (!fsImpl.existsSync(file)) return false;
    // 1 is X_OK; the literal avoids a raw `fs.constants` read on a seam that carries none.
    if (typeof fsImpl.accessSync === 'function') fsImpl.accessSync(file, 1);
    return true;
  } catch (error) {
    return false; // expected: a missing file, or one this user may not execute
  }
}

/**
 * The ABSOLUTE node the service unit/plist runs. An explicit value wins: `ctx.nodeBinExplicit`
 * marks the one the operator gave on the command line (`--node-bin`), and that one has to be an absolute
 * path to an executable file or the run refuses here, before anything is written. Otherwise the
 * checkout's own pinned-node helper, the managed node, `which node` and finally the node running the
 * switch are tried in that order (service-unit.js resolveNodeBin), and a dry run resolves nothing that
 * runs a command -- it names this process's own runtime. Never a bare `node`: launchd and systemd run
 * the unit with their own PATH, which on a real machine holds no node at all.
 */
function resolveServiceNodeBin(ctx) {
  if (ctx.nodeBin) {
    if (!nodePath.isAbsolute(ctx.nodeBin)) {
      return { ok: false, refusal: `--node-bin must be an absolute path, got: ${ctx.nodeBin}` };
    }
    if (ctx.nodeBinExplicit && !isExecutableFile(ctx.nodeBin, ctx.fs)) {
      return { ok: false, refusal: `--node-bin ${ctx.nodeBin} is not an executable file; pass an absolute path to the node the service should run` };
    }
    return { ok: true, nodeBin: ctx.nodeBin };
  }
  if (ctx.dryRun) return { ok: true, nodeBin: ctx.execPath || process.execPath };
  return {
    ok: true,
    nodeBin: serviceUnit.resolveNodeBin({
      checkout: ctx.checkout, home: ctx.home, run: ctx.run, fs: ctx.fs, platform: ctx.platform, fallbackToExecPath: true,
    }),
  };
}

/**
 * The health budget, in milliseconds: the flag (`options.verifyTimeoutMs`, validated by args.js) wins,
 * else the brand-spelled env override (`VERIFY_TIMEOUT_ENV`), else `undefined` so `waitForAnswer`'s own
 * 20 min default applies. A non-integer or negative env value is ignored rather than bricking the run
 * (the flag is the strict spelling; the env var is a convenience).
 */
function resolveVerifyTimeoutMs(options, env) {
  if (Number.isInteger(options.verifyTimeoutMs)) return options.verifyTimeoutMs;
  const raw = env ? env[VERIFY_TIMEOUT_ENV] : undefined;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The fields the switch resolves from the caller's options in ONE place. `uid` is the
 * launchd `gui/<uid>` domain: an explicit value wins, a caller that passes none gets THIS process's own
 * user id through the platform seam, and the literal 0 (which addresses ROOT's domain and silently
 * starts nothing for a non-root operator) is never a default. Windows has no numeric id, so it stays
 * null. `nodeBinExplicit` marks the operator's own `--node-bin`, the one value preflight must verify;
 * `execPath` is the runtime the switch is already running on; `verifyTimeoutMs` is the health budget,
 * resolved flag-then-env (an explicit flag wins over the environment).
 */
function resolveRuntimeOptions({ options = {}, platform, env = process.env } = {}) {
  return {
    uid: Number.isInteger(options.uid) ? options.uid
      : (platform === 'win32' ? null : Number(currentUserKeySync({ platform }))),
    nodeBin: options.nodeBin,
    nodeBinExplicit: options.nodeBinExplicit === true,
    execPath: options.execPath || process.execPath,
    verifyTimeoutMs: resolveVerifyTimeoutMs(options, env),
  };
}

/**
 * The switch's preflight runtime gate, run once the rollback verb has returned (rollback needs
 * neither). Refuses when darwin's `gui/<uid>` cannot be built -- `gui/undefined` is worse than a refusal,
 * and unreachable on a real darwin host -- then resolves the node the unit must name.
 */
function preflightRuntime(ctx) {
  if (ctx.platform === 'darwin' && !Number.isInteger(ctx.uid)) {
    return { ok: false, refusal: "refusing to run: could not resolve the user id for launchd's gui/<uid> domain; run the switch as the user who will own the service" };
  }
  return resolveServiceNodeBin(ctx);
}

// The checkout .env plan, read-only, so the switch's preflight can refuse BEFORE quiesce
// stops anything. `envStep` (switch.js) writes the file; this only reads. `planned` is null when the
// legacy checkout carries no .env (the keep-checkout path never refuses on --backup-env, so preflight
// must not either), and `existing` is null when the target .env is absent.
function planCheckoutEnv({ fs, brand, home, checkout, legacySource }) {
  const legacyEnv = nodePath.join(legacySource, '.env');
  const targetEnv = nodePath.join(checkout, '.env');
  if (!fs.existsSync(legacyEnv)) return { legacyEnv, targetEnv, planned: null, existing: null };
  const maps = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: home, toHome: home });
  const planned = planEnv({ legacyText: fs.readFileSync(legacyEnv, 'utf8'), maps, brand });
  const existing = fs.existsSync(targetEnv) ? fs.readFileSync(targetEnv, 'utf8') : null;
  return { legacyEnv, targetEnv, planned, existing };
}

/**
 * Stop everything a checkout runs and prove it stopped (the module header's three conditions).
 * ctx seams: listProcesses({ cwd }), signal(pid, sig), sleep(ms), isPortFree(port), run (ps/lsof on
 * macOS), selfPid, selfCgroup, helperStopMs, portWaitMs, dryRun.
 * `home` widens the matched set to the legacy home the migrator's `--from` names (the checkout root is
 * `root`). Returns { root, stopped, found, survivors, port: { port, free } | null, residents, reasons,
 * treeRefusal? }. `stopped` is true only when every reason is absent; a dry run lists and returns
 * `stopped: null`. When the CALLER's own chain is a legacy-tree process, nothing is signalled and
 * `treeRefusal` names the pid and the role.
 */
async function stopCheckout(ctx, root, { port = null, residents: checkResidents = true, home = null } = {}) {
  if (!root) throw new Error('stopCheckout needs the checkout root');
  const selfPid = Number.isInteger(ctx.selfPid) ? ctx.selfPid : process.pid;
  const processes = lister(ctx)();
  const record = { root, stopped: null, found: [], survivors: [], port: null, residents: [], reasons: [] };
  const fromInside = callerTreeMatch(processes, selfPid, { root, home });
  if (fromInside) {
    // Fail closed BEFORE any signal: the switch was started from inside the tree it must stop.
    record.stopped = false;
    record.treeRefusal = fromInside;
    record.reasons.push(`refusing to stop the legacy tree from inside it: this process is pid ${fromInside.pid} (${fromInside.role}); run the switch from outside the legacy ${fromInside.role}`);
    return record;
  }
  const found = stopTargets(processes, root, selfPid, { home, ctx });
  record.found = found.map(describe);
  if (!ctx.dryRun && found.length) record.survivors = await terminate(ctx, found.map(({ pid }) => pid));
  if (record.survivors.length) record.reasons.push(`still running after SIGKILL: pid ${record.survivors.join(', ')}`);
  if (Number.isInteger(port)) {
    const free = ctx.dryRun ? null : await waitPort(ctx, port);
    record.port = { port, free };
    if (free === false) record.reasons.push(`port ${port} is still in use`);
  }
  if (checkResidents) {
    const procs = lister(ctx)({ cwd: true });
    const chain = selfChain(procs, selfPid);
    const gone = new Set(record.found.map(({ pid }) => pid).filter((pid) => !record.survivors.includes(pid)));
    record.residents = procs
      .filter((proc) => !chain.has(proc.pid) && !gone.has(proc.pid) && insideCheckout(proc.cwd, root) !== null)
      .map(describe);
    if (record.residents.length) record.reasons.push(`process(es) still working inside ${root}: ${record.residents.map(({ pid, command }) => `${pid} (${command.slice(0, 80)})`).join(', ')}`);
  }
  if (!ctx.dryRun) record.stopped = record.reasons.length === 0;
  return record;
}

// The switch's own ctx, mapped onto the seams stopCheckout reads (its port wait is the switch's stop
// budget). Moved here with stopLegacyTree so the switch file stays under its line cap.
function switchSeams(ctx) {
  return {
    listProcesses: ctx.listProcesses, signal: ctx.signal, sleep: ctx.sleep, isPortFree: ctx.isPortFree, run: ctx.run,
    helperStopMs: ctx.helperStopMs, portWaitMs: ctx.stopTimeoutMs, dryRun: ctx.dryRun,
    selfPid: ctx.selfPid, selfCgroup: ctx.selfCgroup,
    // The migrator's own quiesce (quiesce-checkout.js) reads the legacy home off its checkoutCtx, so the
    // widened HOME set reaches it too (the switch passes this ctx to runMigrator).
    home: ctx.from,
  };
}

/**
 * The switch's stop of the WHOLE legacy tree, in the migrator's own quiesce order: the legacy SERVICE
 * job first (it holds the port its checkout's workers were bound to), then the checkout's/home's
 * processes. Reused by the switch's quiesce step and its live-evidence window step, so the definition
 * of "stopped" cannot drift. A dry run lists what would be stopped and signals nothing; a refusal
 * (a survivor, a busy port, a resident, or a caller running from inside the tree) is pushed to the
 * run's refusals and returned as `{ refused: true }` (fail closed -- nothing is migrated on an
 * unproven-quiet source).
 */
async function stopLegacyTree(ctx, { commands = null } = {}) {
  const out = { refused: false, checkout: null };
  if (commands && commands.stop) {
    if (ctx.dryRun) {
      ctx.note(`dry run: would stop the legacy job (${commands.stop.file} ${commands.stop.args.join(' ')})`);
    } else {
      ctx.exec(commands.stop.file, commands.stop.args);
      ctx.note(`stopped the legacy job (${commands.stop.file} ${commands.stop.args.join(' ')})`);
    }
  }
  const record = await stopCheckout(switchSeams(ctx), ctx.legacySource, { port: ctx.port, home: ctx.from });
  out.checkout = record;
  // refusal-class: runtime a caller running from inside the legacy tree is only known after the scan
  if (record.treeRefusal) { ctx.result.refusals.push(record.reasons[0]); out.refused = true; return out; }
  if (record.found.length) ctx.note(`${ctx.dryRun ? 'would stop' : 'stopped'} ${record.found.length} legacy tree process(es): ${record.found.map((entry) => entry.pid).join(', ')}`);
  if (record.survivors.length) {
    // refusal-class: runtime a process that survived SIGKILL is only known after the stop attempt
    ctx.result.refusals.push(`legacy tree process(es) still running after SIGKILL: ${record.survivors.join(', ')}; stop them, then run the switch again`);
    out.refused = true;
    return out;
  }
  if (record.port && record.port.free === false) {
    // refusal-class: runtime the legacy service stop result is only known at run time
    ctx.result.refusals.push(`the legacy service did not stop: port ${ctx.port} is still in use; stop it, then run the switch again`);
    out.refused = true;
    return out;
  }
  if (record.residents.length) {
    // refusal-class: runtime residual checkout activity is only known at stop time
    ctx.result.refusals.push(`${record.reasons.find((line) => line.startsWith('process(es) still working'))}; close them (the owner's drain), then run the switch again`);
    out.refused = true;
    return out;
  }
  return out;
}

module.exports = {
  listProcesses, helperProcesses, isWorkerOf, stopCheckoutHelpers, stopCheckout, stopTargets, ownScope,
  treeRole, treeProcesses, callerTreeMatch, stopLegacyTree, switchSeams,
  probePortFree, waitPort, DEFAULT_VERIFY_TIMEOUT_MS, VERIFY_TIMEOUT_ENV, waitForAnswer,
  isExecutableFile, resolveServiceNodeBin, resolveRuntimeOptions, preflightRuntime,
  planCheckoutEnv,
};

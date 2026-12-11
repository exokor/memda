'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const OLD_STAMP = '2020-01-01T00:00:00.000Z';

// The PID domain THIS host's observer reports. A fixture record that stands for an owner in the
// observer's own domain must carry it EXPLICITLY: a record with no pidScope is a Linux
// legacy row, which the classifier retains as UNKNOWN on purpose, so omitting the stamp
// would silently turn "same-domain owner" fixtures into a different test. `scoped()` is
// the one place the stamp is applied, so the intent is visible at each fixture site.
const SCOPE = require('../../../tools/test-broker-context').pidScope();
// The ONE decoder for a persisted broker record. Every physical
// `owner.json`/queue fixture below is read through it, so a record the producer wrote as an
// envelope is asserted as its LOGICAL record; a flat legacy fixture still returns itself.
// Raw-byte assertions keep using readFileSync directly.
const encodeBrokerRecord = require('../../../tools/test-broker-context').encodeBrokerRecord;
const decodeBrokerRecord = require('../../../tools/test-broker-context').decodeBrokerRecord;

function readOwner(ownerFile) {
  return decodeBrokerRecord(JSON.parse(fs.readFileSync(ownerFile, 'utf8')), 'owner');
}

function readQueueFile(dir) {
  return decodeBrokerRecord(JSON.parse(fs.readFileSync(path.join(dir, '.admission-queue.json'), 'utf8')), 'queue');
}

function scoped(record) {
 // Explicit intent wins: a fixture that already names a scope -- another namespace's string,
 // or an explicit null for "unknown" -- is preserved verbatim, never retagged as this host's.
  if (record && Object.prototype.hasOwnProperty.call(record, 'pidScope')) return record;
  return { ...record, pidScope: SCOPE };
}



// Every dir these two factories make is removed when the file ends: most call sites have no
// `t` to hang a t.after on (leaked `slot-broker-test-*` and `slot-broker-retirement-*` dirs in a
// host $TMPDIR were these), so the factories keep the list themselves -- the same
// shape tests/privacy-scan.test.js uses for its policy homes.
const tmpDirs = [];
function rememberTmpDir(dir) { tmpDirs.push(dir); return dir; }
test.after(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function makeTmpDir() {
  return rememberTmpDir(fs.mkdtempSync(path.join(os.tmpdir(), 'slot-broker-test-')));
}

function alwaysAliveKill() {
  return () => true;
}

// A kill() double: pid is "alive" unless it's in the deadSet.
function killWithDead(deadSet) {
  return (pid) => {
    if (deadSet.has(pid)) {
      const error = new Error('no such process');
      error.code = 'ESRCH';
      throw error;
    }
    return true;
  };
}

// sampleIdleCores() (test-host-sample.js) reads os.cpus() TWICE per call (before
// a sampleMs sleep, then after) and diffs them. This factory drives successive
// sampleIdleCores() calls to fractions[0], fractions[1], ... exactly: only the
// SECOND cpus() read of each pair advances the synthetic idle/total counters, so
// the delta over that pair is exactly fractions[i] (capped at the last entry once
// exhausted) regardless of how many cpus() reads happen inside a call.
function makeIdleCpusSequence(fractions) {
  let n = 0;
  let idle = 0;
  let total = 0;
  return () => {
    if (n % 2 === 1) {
      const frac = fractions[Math.min((n - 1) / 2, fractions.length - 1)];
      idle += Math.round(1000 * frac);
      total += 1000;
    }
    n += 1;
    return [{ times: { user: total - idle, nice: 0, sys: 0, idle, irq: 0 } }];
  };
}

// A cpus() double that reads as fully idle on every call (idle
// grows without bound, user/nice/sys/irq stay 0) -- used by tests that are
// about directory capacity/reap/tokens, NOT about idle admission, so that
// acquire()'s idle gate (live on every beyond-floor acquire)
// never blocks or depends on the real host's actual idle level.
function alwaysIdleCpus() {
  let idle = 0;
  return () => {
    idle += 1000;
    return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }];
  };
}

// The barrier: a broker that attempted a waiting request and refused it leaves the request REQUESTED
// with attemptingAt stamped, so an absence assertion after this reads a decided state, not a pause.
function waitForRefusedAttempt(dir, label) {
  return S.waitFor(() => S.readQueue(dir).requests.some((row) => row.state === 'REQUESTED' && row.attemptingAt), { intervalMs: 5, label });
}

// A monotonically-advancing fake clock, for tests that need
// _recentIdleSample()'s "reuse if <= 1s old" cache to always be treated as
// stale between successive gate decisions (so a sequence-based cpus() double
// advances exactly once per decision, not once per decision minus however
// many decisions land within the same real millisecond).
function makeAdvancingNow(stepMs = 1500) {
  let t = 0;
  return () => {
    t += stepMs;
    return t;
  };
}

// rmSync(dirPath, {recursive:true}) unlinks owner.json
// BEFORE rmdir'ing the (now transiently EMPTY) directory as two separate
// syscalls -- and POSIX rename() onto an EMPTY directory SUCCEEDS. A
// concurrent _claimDir's renameSync(tmp, dirPath) landing in that window
// would silently replace the disappearing slot -- the last two-holder path.
// Fixed: _verifiedRemove renames the slot dir ASIDE to a uniquely-named
// tombstone (one atomic syscall -- dirPath is either still fully-formed or
// already gone, never transiently empty there) and only THEN rmSync's the
// (now-private) tombstone. Asserted here by recording every rmSync/renameSync
// call: the slot dir's own path must never be the rmSync target.
function makeRecordingFs(real) {
  const calls = { rmSync: [], rmdirSync: [], recursiveRmSync: [], renameSync: [] };
  const wrapped = Object.create(real);
  wrapped.rmSync = (...args) => {
    calls.rmSync.push(args[0]);
 // A RECURSIVE rm is the unsafe disposal shape at an
 // unverified site, so it is recorded separately and can be scoped to one
 // path and one phase -- never asserted as "no rm anywhere in the module".
    if (args[1] && args[1].recursive === true) calls.recursiveRmSync.push(args[0]);
    return real.rmSync(...args);
  };
  wrapped.rmdirSync = (...args) => { calls.rmdirSync.push(args[0]); return real.rmdirSync(...args); };
  wrapped.renameSync = (...args) => { calls.renameSync.push(args); return real.renameSync(...args); };
  return { wrapped, calls };
}

function esrch() { const error = new Error('gone'); error.code = 'ESRCH'; return error; }

// A queued head whose owner is idle-gated (holds
// its floor, host has no idle core) used to be selected -- unconditionally once
// `protected` -- and nobody else could claim on its behalf, so every other tenant
// timed out with free slots on the host. Legacy rows carry no attemptingAt.
function makeSharedClock(stepMs) { let t = 1_000_000; return () => (t += stepMs); }
// `family` is the gate-RUN family the row would carry in production (tools/test-gate.sh
// exports one CTM_TEST_SLOT_FAMILY per run; the broker stamps it on every row). Optional and
// defaulted to null, so every call site keeps producing exactly the row it did before --
// only a test that exercises the sibling/foreign-family branch passes one.
function legacyProtectedHead(broker, pid, tenantId, suffix = "", family = null) {
  const queue = S.readQueue(broker.dir);
  const row = scoped({ id: `head-${pid}${suffix}`, ticket: queue.nextTicket++, state: 'REQUESTED', tenantId, runId: 'r', pid, resource: broker._resourceRequest({}), exclusive: null, bypasses: 2, bypassAllowance: 2, protected: true, family });
  queue.requests.push(row); S.writeQueue(broker.dir, queue); return row;
}

// A same-tenant cap refusal is a LOCAL wait, not host
// contention -- it must restart the admission clock, count separately from a
// lock miss, and explain itself on the wait line instead of collapsing to
// "no attempt reached selection yet".
function tenantCapQueue(tenantId, count, pidBase = 6000) {
  const requests = [];
  for (let i = 0; i < count; i += 1) {
    requests.push(scoped({ id: `cap-${tenantId}-${i}`, ticket: i + 1, state: 'REQUESTED', tenantId, runId: 'r', pid: pidBase + i, resource: { cpuSlots: 1, memoryBytes: 10 }, exclusive: null, bypasses: 0, bypassAllowance: 1, protected: false }));
  }
  return { version: 1, nextTicket: count + 1, requests };
}

// The private per-INSTANCE pending-admission
// FIFO. Every probe below drives the head's poll loop to a KNOWN parking point
// by replacing `_sleep` with a deferred promise -- one parked sleep is one
// pending global admission this instance has in flight, so "at most one
// pending global acquire per instance" is a count of parked loops, not a
// timing measurement. The abort wiring mirrors the real `_sleep` contract
// (reject AbortError on the caller's signal), so an active entry's abort still
// travels the production path.
function deferredSleeps(broker) {
  const parked = [];
  broker._sleep = (ms, signal) => new Promise((resolve, reject) => {
    const entry = { resolve, reject };
    parked.push(entry);
    if (signal) {
      const onAbort = () => { const error = new Error('aborted'); error.name = 'AbortError'; reject(error); };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return parked;
}

function makeRetireWorld() {
  return rememberTmpDir(fs.mkdtempSync(path.join(os.tmpdir(), 'slot-broker-retirement-')));
}

function retireRecord(pid, letter) {
  return scoped({ pid, ppid: 100, delegationNonce: letter.repeat(32), since: new Date(S.RETIRE_T0).toISOString() });
}

function publishClaim(dirPath, record, extraFiles) {
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, 'owner.json'), JSON.stringify(scoped(record)));
  for (const [name, bytes] of Object.entries(extraFiles || {})) fs.writeFileSync(path.join(dirPath, name), bytes);
}

function claimBytes(dirPath) {
  return fs.readFileSync(path.join(dirPath, 'owner.json'), 'utf8');
}

// Ages a path against the INJECTED clock (RETIRE_T0-relative), never real
// elapsed time: negative offsets are older than the 60s cutoff, positive are
// fresher.
function ageAgainstInjectedClock(target, offsetMs) {
  const when = new Date(S.RETIRE_T0 + offsetMs);
  fs.utimesSync(target, when, when);
}

function retireBroker(dir, wrapped, record) {
  return new S.HostSlotBroker({
    dir, capacity: 2, fs: wrapped, kill: () => {}, now: () => S.RETIRE_T0,
    owner: { ...record, tenantId: 'synthetic-retirement' },
  });
}

// Records BOTH disposal APIs and always delegates to the REAL underlying call,
// so a case observes the mechanism instead of replacing it.
function makeDisposalSeam(real) {
  const calls = { rmSync: [], rmdirSync: [] };
  const wrapped = Object.create(real);
  wrapped.rmSync = (target, ...rest) => { calls.rmSync.push({ target, options: rest[0] }); return real.rmSync(target, ...rest); };
  wrapped.rmdirSync = (target, ...rest) => { calls.rmdirSync.push({ target }); return real.rmdirSync(target, ...rest); };
  return { wrapped, calls };
}

// ---------------------------------------------------------------------------
// No-op writes.
//
// The broker polls every 250 ms (pollMs). Two of its per-poll filesystem
// operations changed no observable state at all:
// (a) .admission-queue.json was rewritten (unique tmp + rename) on EVERY poll,
// including an idle-gated poll whose transaction mutated nothing;
// (b) _claimDir staged a whole `.claim-*` directory (mkdtemp + owner.json) and
// deleted it again for every probe of a slot it could not have taken --
// _scanForSlot probes up to `capacity` slots per willing poll.
// (a) is now guarded by writeQueue's `previousJson`, (b) by an occupancy read
// before mkdtemp. Both helpers below observe the churn SHAPE (a syscall that
// touched a path), never "the bytes happened to match".
// ---------------------------------------------------------------------------

// Every writeQueue() write is a unique tmp file plus a rename onto the queue
// path, so a skipped write is "no writeFileSync/renameSync for that path at all".
// `commits` counts writeQueue calls (one rename each); `calls` counts the raw
// syscalls, both of which a skipped write performs zero of.
function makeQueueWriteSpy(dir) {
  const queueFile = path.join(dir, '.admission-queue.json');
  const calls = [];
  const wrapped = Object.create(fs);
  wrapped.writeFileSync = (file, ...rest) => {
    if (typeof file === 'string' && file.startsWith(queueFile)) calls.push({ op: 'write', file });
    return fs.writeFileSync(file, ...rest);
  };
  wrapped.renameSync = (from, to) => {
    if (typeof from === 'string' && from.startsWith(queueFile)) calls.push({ op: 'rename', from, to });
    return fs.renameSync(from, to);
  };
  return { wrapped, calls, queueFile, commits: () => calls.filter((call) => call.op === 'rename').length };
}

// A staging ledger: every mkdtempSync under the broker dir, and what became of
// it -- 'claimed' (the staged dir itself was renamed into its target),
// 'container' (something was renamed INTO it: a .dead-* tombstone), or
// 'discarded' (removed without ever having been renamed). `discarded` IS the
// "stages and deletes a whole dir per occupied-slot probe" churn.
function makeClaimStagingSpy() {
  const entries = [];
  const slotClaimAttempts = [];
  const wrapped = Object.create(fs);
 // A staging container is now created by a plain (non-recursive)
 // mkdirSync under one fixed name per process -- `.claim-<pid>` /
 // `.dead-<pid>` -- and only falls back to mkdtempSync when that name is
 // already taken (a retained container, or a predecessor with this pid). The
 // ledger must record BOTH shapes, or "did this poll stage a claim dir?" would
 // read as "no" for the whole of the staging path and the assertions below would pass
 // vacuously.
  const record = (dir) => { const entry = { dir, outcome: null, target: null }; entries.push(entry); return entry; };
  wrapped.mkdirSync = (target, ...rest) => {
    const result = fs.mkdirSync(target, ...rest);
    if (!(rest[0] && rest[0].recursive) && /^\.(?:claim|dead)-\d+$/.test(path.basename(target))) record(target);
    return result;
  };
  wrapped.mkdtempSync = (prefix) => {
    const entry = record(fs.mkdtempSync(prefix));
    return entry.dir;
  };
  wrapped.renameSync = (from, to) => {
 // Any attempt to move a staged claim ONTO a numbered slot dir. Recorded
 // before delegating, so a rename that FAILS (the occupied-slot probe) still
 // shows up.
    if (/^\d+$/.test(path.basename(to))) slotClaimAttempts.push(to);
    const result = fs.renameSync(from, to); // throws for a lost claim race
 // The fixed name is reused by every later claim in this process, so the
 // entry to settle is the first one at this path that has no outcome yet.
    const staged = entries.find((item) => item.dir === from && !item.outcome);
    if (staged) { staged.outcome = 'claimed'; staged.target = to; }
    else {
 // Something was renamed INTO a staged dir: a .dead-* tombstone container.
      const container = entries.find((item) => !item.outcome && (item.dir === to || to.startsWith(item.dir + path.sep)));
      if (container) container.outcome = 'container';
    }
    return result;
  };
  wrapped.rmSync = (target, ...rest) => {
    const entry = entries.find((item) => item.dir === target && !item.outcome);
    if (entry) entry.outcome = 'discarded';
    return fs.rmSync(target, ...rest);
  };
  return { wrapped, entries, slotClaimAttempts, discarded: () => entries.filter((item) => item.outcome === 'discarded') };
}

function wp1Spawn(script, args, stdio = ['ignore', 'pipe', 'pipe']) {
  const { spawn } = require('node:child_process');
  return spawn(process.execPath, [script, ...args], { stdio });
}

function wp1KillOnTeardown(t, child) {
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
}

function wp1ReadJsonLine(child) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`holder printed no line within 10 s (stderr: ${stderr})`)), 10_000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl !== -1) { clearTimeout(timer); resolve(JSON.parse(buffer.slice(0, nl))); }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('exit', (code, signal) => { clearTimeout(timer); reject(new Error(`holder exited ${code}/${signal} before it printed: ${stderr}`)); });
  });
}

function wp1WaitChildExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => { child.once('exit', () => resolve()); });
}

function startMapOf(map) {
  return (pid) => (Object.prototype.hasOwnProperty.call(map, pid) ? map[pid] : null);
}

function writeStampedSlot(dir, slot, record) {
  const slotDir = path.join(dir, String(slot));
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(scoped(record)));
  return slotDir;
}

// A numbered slot dir stamped with `owner.json` (optionally carrying a
// processRegistry descriptor that points at a real children.json on disk) plus
// an optional `.delegates/<gen>.json` link directory whose TARGETS do not exist
// (a dangling delegate link).
function reapFixture(t, {
  slot = 0, ownerPid = 7101, ownerStart = 'owner-start', since = OLD_STAMP,
  children = [], links = [], registry = true,
} = {}) {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = scoped({ pid: ownerPid, ppid: 1, worktree: '/x', phase: 'p', since });
  if (registry) {
    const registryPath = path.join(dir, 'registry.json');
    const descriptor = { path: registryPath, generation: 'gen-owner', ownerPid, ownerStart };
    record.processRegistry = descriptor;
    fs.writeFileSync(registryPath, JSON.stringify({ ...descriptor, children }));
    if (links.length) {
      const delegateDir = `${registryPath}.delegates`;
      fs.mkdirSync(delegateDir);
      for (const link of links) {
        const linked = { path: path.join(dir, `${link.generation}-target.json`), ...link };
        fs.writeFileSync(path.join(delegateDir, `${linked.generation}.json`), JSON.stringify(linked));
      }
    }
  }
  return { dir, slotDir: writeStampedSlot(dir, slot, record), record };
}

function reapBroker(dir, { kill, startOf, now = () => S.FIXTURE_NOW } = {}) {
  return new S.HostSlotBroker({ dir, capacity: 1, fairAdmission: false, kill, startOf, now });
}

function snapshotTree(root) {
  const out = {};
  const walk = (current, prefix) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else out[rel] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(root, '');
  return out;
}

// ─── The operator surface ────────────────
//
// The CLI's two commands are thin wrappers over HostSlotBroker.status/reapable/
// reap; these tests drive those statics directly against a FIXTURE broker dir
// (a tmp dir), never the real shared host dir, and never spawn a process.
function operatorFixture(t) {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // slot 0: dead holder whose running child pid is now a daemon -> REAPABLE
  const registryPath = path.join(dir, 'registry.json');
  const descriptor = { path: registryPath, generation: 'gen-dead', ownerPid: 7101, ownerStart: 'owner-start' };
  fs.writeFileSync(registryPath, JSON.stringify({ ...descriptor, children: [{ state: 'running', pid: 7711, birth: 'child-birth' }] }));
  writeStampedSlot(dir, 0, { pid: 7101, ppid: 1, worktree: '/dead', phase: 'p', since: OLD_STAMP, processRegistry: descriptor });
 // slot 1: live holder -> LIVE
  writeStampedSlot(dir, 1, { pid: 7201, ppid: 1, worktree: '/live', phase: 'p', since: S.FRESH_STAMP });
 // slot 2: unreadable stamp -> UNREADABLE
  fs.mkdirSync(path.join(dir, '2'));
  fs.writeFileSync(path.join(dir, '2', 'owner.json'), '{torn');
 // a token and the admission lock, both dead-owned: reap must never touch them
  writeStampedSlot(path.join(dir, 'tokens'), 'browser', { pid: 7301, ppid: 1, worktree: '/dead', phase: 'p', since: OLD_STAMP });
  writeStampedSlot(dir, '.admission', { pid: 7302, ppid: 1, worktree: '/dead', phase: 'p', since: OLD_STAMP });
  return {
    dir,
    limits: { kill: killWithDead(new Set([7101, 7301, 7302])), startOf: startMapOf({ 7711: 'daemon-start' }), now: () => S.FIXTURE_NOW, capacity: 3, memoryBudgetBytes: 1024 },
  };
}
exports.SCOPE = SCOPE;
exports.scoped = scoped;
exports.encodeBrokerRecord = encodeBrokerRecord;
exports.decodeBrokerRecord = decodeBrokerRecord;
exports.readOwner = readOwner;
exports.readQueueFile = readQueueFile;
exports.makeTmpDir = makeTmpDir;
exports.alwaysAliveKill = alwaysAliveKill;
exports.killWithDead = killWithDead;
exports.makeIdleCpusSequence = makeIdleCpusSequence;
exports.alwaysIdleCpus = alwaysIdleCpus;
exports.waitForRefusedAttempt = waitForRefusedAttempt;
exports.makeAdvancingNow = makeAdvancingNow;
exports.makeRecordingFs = makeRecordingFs;
exports.esrch = esrch;
exports.makeSharedClock = makeSharedClock;
exports.legacyProtectedHead = legacyProtectedHead;
exports.tenantCapQueue = tenantCapQueue;
exports.deferredSleeps = deferredSleeps;
exports.makeRetireWorld = makeRetireWorld;
exports.retireRecord = retireRecord;
exports.publishClaim = publishClaim;
exports.claimBytes = claimBytes;
exports.ageAgainstInjectedClock = ageAgainstInjectedClock;
exports.retireBroker = retireBroker;
exports.makeDisposalSeam = makeDisposalSeam;
exports.makeQueueWriteSpy = makeQueueWriteSpy;
exports.makeClaimStagingSpy = makeClaimStagingSpy;
exports.wp1Spawn = wp1Spawn;
exports.wp1KillOnTeardown = wp1KillOnTeardown;
exports.wp1ReadJsonLine = wp1ReadJsonLine;
exports.wp1WaitChildExit = wp1WaitChildExit;
exports.startMapOf = startMapOf;
exports.writeStampedSlot = writeStampedSlot;
exports.reapFixture = reapFixture;
exports.reapBroker = reapBroker;
exports.snapshotTree = snapshotTree;
exports.operatorFixture = operatorFixture;

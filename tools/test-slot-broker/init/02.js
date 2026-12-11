'use strict';
const S = require('../state');
const projectObserved = require('../parts/01-project-observed');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PORT_BASE = 30000;
const PORT_RANGE_END = 30999;
const PORT_BLOCK_SIZE = 64;
const MAX_PORT_SLOTS = 15;
const WAIT_WARN_MS = 5000;
const ATTEMPT_FRESH_MS = 3000;
const TENANT_PLAN_GRACE_MS = 5000;
const WAIT_REPEAT_MS = 30_000;
const LOCK_TRIES = 6;
const LOCK_RETRY_MIN_MS = 2;
const LOCK_RETRY_JITTER_MS = 8;
const REAP_INTERVAL_MS = 1000;
const O_EXLOCK_DARWIN = 0x20;
const ADMISSION_KERNEL_LOCK = '.admission.lock';
const RECENT_SAMPLE_MS = 1000;
// The grant log's directory, beside every other broker state file (contexts/, tokens/,
// port-blocks/). One append-only JSONL per UTC day; `land stats` finds it through the SAME broker
// directory authority (tools/test-broker-context.js#defaultBrokerDir), never a hard-coded path.
const GRANT_LOG_DIR = 'grant-log';
// The broker's EXISTING lease ceiling is named ONCE, in the module both
// sides already share (tools/test-broker-context.js -- the broker requires it for the queue codec, so
// this direction adds no edge and closes no cycle). The grant-log reader closes an unmatched open
// lease at exactly this age instead of keeping a second copy of the number. Published on the shared
// state so init/03.js can export it: the loader runs 02 before 03, and both before any constructor.
const { DEFAULT_MAX_LEASE_AGE_MS, roleOfRegisteredContext, DEFAULT_BACKGROUND_RESIDENCY_CAP_MS, YIELD_INTENT_PREFIX, isYieldIntentName, backgroundYieldPass, readBackgroundYield, backgroundYieldError } = require('../../test-broker-context');
S.DEFAULT_MAX_LEASE_AGE_MS = DEFAULT_MAX_LEASE_AGE_MS; S.DEFAULT_BACKGROUND_RESIDENCY_CAP_MS = DEFAULT_BACKGROUND_RESIDENCY_CAP_MS; // The measured cooperative cap, published beside the lease ceiling.
// The sibling-FAMILY admission rule lives in its own module (see ../sibling-family.js for
// the full rationale) so this frozen file keeps only the call sites.
const siblingFamily = require('../sibling-family');
// The ONE read of the broker-priority switch lives in the pure policy module
// (tools/test-admission-policy.js#brokerPriorityEnabled). Published on the shared state so a test can
// read the same value the broker acts on, without a second copy of the switch's name or default.
const { brokerPriorityEnabled } = require('../../test-admission-policy');
S.brokerPriorityEnabled = brokerPriorityEnabled;



S.HostSlotBroker = class HostSlotBroker {
  constructor({
    // Host-shared state must NOT follow a hermetic child's TMPDIR (which
    // now points inside that run's own disposable root). Read the runner's original host
    // tmpdir inline -- a require here would break every fixture copy list (see
    // tools/test-broker-protocol.js REQUIRED_FILES / tools/test-fixture.js).
    dir = path.join(process.env.CTM_TEST_HOST_TMPDIR || os.tmpdir(), 'ctm-memda-test-slots'),
    // Host port-block registry (parts/01-project-observed.js#hostPortBlockDir): co-located by
    // default so broker dirs on temp dirs stay hermetic; production passes the ONE host-wide path.
    portBlockDir = path.join(dir, 'port-blocks'),
    capacity = Math.max(2, os.availableParallelism() - 2),
    owner = { pid: process.pid, ppid: process.ppid, worktree: process.cwd(), phase: '' },
    sampleMs = 500,
    admitIdleCores = 1.0,
    holdIdleCores = 0.5,
    floor = 1,
    pollMs = 250,
    // Pid-only liveness is a
    // pid-reuse hazard on a long-lived host -- a stamp older than this is
    // stale and reaped even if its pid now belongs to a live, unrelated
    // process. 2h default: generous next to the 900s e2e file budget.
    maxLeaseAgeMs = DEFAULT_MAX_LEASE_AGE_MS,
    memoryBudgetBytes = Math.min(16 * 1024 ** 3, Math.floor(os.totalmem() / 4)),
    defaultMemoryBytes = 512 * 1024 ** 2,
    admissionTimeoutMs = 120_000,
    // A permanently saturated host must not wait
    // forever even though idle-gated polls restart the admission clock
    // (see acquire()) -- this hard wall-clock ceiling bounds the WHOLE wait,
    // independent of `started` restarts. Default 15x admissionTimeoutMs (30
    // min for the 120s default).
    admissionHardCeilingMs = admissionTimeoutMs * 15,
    now = Date.now,
    cpus = os.cpus,
    // The port-less growth ceiling (capacityFor) reads the host's
    // physical core count through this injectable -- a test hermetically
    // controls it the same way it controls `cpus` for idle sampling, instead
    // of depending on the real host's actual core count.
    availableParallelism = os.availableParallelism,
    kill = process.kill,
    // The start-time identity reader the dead-owner
    // descendant walk compares a recorded child's `birth` against. Injectable
    // so the unit tier never spawns `ps`.
    startOf = S.processStart,
    // The reader this broker observes ITS OWN PID domain through.
    // Injectable exactly like kill/startOf so the unit tier never reads the host /proc.
    // The observed value is captured ONCE, here; it is NEVER taken from an owner record,
    // and a null (unobservable/foreign-looking) scope is a refusal at the two fresh
    // admission entry points (_claimDir / _withAdmissionLock), never a guess.
    pidScope: observeScope = S.pidScope,
    fs: fsImpl = fs,
    fairAdmission = true,
    // The darwin kernel-lock admission protocol is on by default
    // and overridable so a test can exercise the legacy mkdir-only path
    // and so a fake/injected fs without openSync/fstatSync falls back
    // instead of crashing.
    kernelAdmission = S.KERNEL_ADMISSION,
  } = {}) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error(`HostSlotBroker: invalid capacity ${capacity}`);
    }
    if (typeof dir !== 'string' || !dir) {
      throw new Error(`HostSlotBroker: invalid dir ${dir}`);
    }
    if (typeof portBlockDir !== 'string' || !portBlockDir) throw new Error(`HostSlotBroker: invalid portBlockDir ${portBlockDir}`);
    this.dir = dir;
    this.portBlockDir = portBlockDir;
    // This clamp is deliberately on the directory capacity ITSELF, not the port
    // arithmetic: the earlier arithmetic-only clamp let two DIFFERENT directory slots
    // (e.g. 14 and 19, both clamped to port-slot 14) collide on the same port block.
    // Every
    // slot this broker ever hands out now has a unique port block by
    // construction -- `_portsFor` needs no clamp of its own any more.
    if (capacity > MAX_PORT_SLOTS) {
      if (!S.portCapacityWarned) {
        S.portCapacityWarned = true;
        process.stderr.write(`[slot-broker] requested capacity ${capacity} exceeds ${MAX_PORT_SLOTS} slots' worth of ports (${PORT_BASE}-${PORT_RANGE_END} at ${PORT_BLOCK_SIZE}/slot) -- clamped to ${MAX_PORT_SLOTS}\n`);
      }
      this.capacity = MAX_PORT_SLOTS;
    } else {
      this.capacity = capacity;
    }
    this.owner = { ...(owner || {}), delegationNonce: owner?.delegationNonce || crypto.randomBytes(16).toString('hex') };
    const identityMaterial = this.owner.tenantId || projectObserved.worktreeRootOf(this.owner.worktree || process.cwd());
    this.tenantId = this.owner.tenantId || crypto.createHash('sha256').update(identityMaterial).digest('hex');
    this.runId = this.owner.runId || crypto.randomUUID();
    // The LANDING ROLE this broker's work carries ('admission-lint' | 'train' |
    // 'verifier' | 'landing'), or null for a session pre-commit gate / the nightly. It is stamped on
    // every queue row this instance writes, so the pure policy can put landing work at the head of
    // the line, and on every grant/release row of the grant log (see _logSlotEvent). Anything that
    // is not a non-empty string is null -- an unknown role is a session, never a guessed landing one.
    //
    // The owner record is the FIRST source, but it is not the only one. A runner that
    // RESOLVES a registered context and then builds its broker owner without copying the context's
    // role (tools/test-runner-adapter/parts/02-read-delegated.js -- the ctm-changed/lint-parallel
    // phase runner) used to fall through to null here, so a VERIFIER's phase child registered as an
    // ordinary session tenant: a verifier printed `role session` wait lines from
    // a process whose env carried LAND_JOB_KIND=verifier and whose inherited context role WAS
    // 'verifier'. The context record REGISTERED under this runId is the single source of that
    // identity, so an owner with no role inherits the role its context registered -- never a LESSER
    // one -- a lesser role is what is forbidden here.
    this.role = typeof this.owner.role === 'string' && this.owner.role
      ? this.owner.role
      : roleOfRegisteredContext(dir, this.runId, fsImpl);
    // The gate-run FAMILY (stamped on every queue row and physical claim below).
    this.family = siblingFamily.resolveFamily(this.owner, dir, this.runId, fsImpl);
    this.campaign = projectObserved.normalizeCampaign(this.owner.campaign) || projectObserved.campaignFromEnv(process.env); // The deflake receipt campaign this instance serves -- an explicit owner.campaign wins, else the PROCESS ENV's (../parts/01-project-observed.js#campaignFromEnv), so a runner that builds its own owner (the CTM suite runner) still joins the campaign
    // This run's slot-wait aggregate, IN MEMORY only; the ONE row is appended at settle.
    this._slotWait = { acquisitions: 0, totalWaitMs: 0, maxWaitMs: 0, fullPolls: 0, idleGatedPolls: 0 }; this._yieldRefusals = 0; // How often THIS run was refused renewal by the background-residency cap.
    // A gate's phases share tenant/run/PID identity; advisory work belongs to
    // this producer instance, never to the last writer of the tenant total.
    this._tenantPlanId = crypto.randomUUID();
    this.fairAdmission = fairAdmission !== false;
    this.sampleMs = sampleMs;
    this.admitIdleCores = admitIdleCores;
    this.holdIdleCores = holdIdleCores;
    this.floor = Math.max(1, Number(floor) || 1);
    this.pollMs = Math.max(1, Number(pollMs) || 250);
    this.maxLeaseAgeMs = Math.max(1, Number(maxLeaseAgeMs) || DEFAULT_MAX_LEASE_AGE_MS);
    if (!Number.isSafeInteger(memoryBudgetBytes) || memoryBudgetBytes < 1) throw new Error(`HostSlotBroker: invalid memoryBudgetBytes ${memoryBudgetBytes}`);
    if (!Number.isSafeInteger(defaultMemoryBytes) || defaultMemoryBytes < 1) throw new Error(`HostSlotBroker: invalid defaultMemoryBytes ${defaultMemoryBytes}`);
    if (!Number.isSafeInteger(admissionTimeoutMs) || admissionTimeoutMs < 1) throw new Error("HostSlotBroker: invalid admissionTimeoutMs");
    this.admissionTimeoutMs = admissionTimeoutMs;
    if (!Number.isSafeInteger(admissionHardCeilingMs) || admissionHardCeilingMs < 1) throw new Error("HostSlotBroker: invalid admissionHardCeilingMs");
    this.admissionHardCeilingMs = admissionHardCeilingMs;
    this._pendingReleases = new Set();
    this.memoryBudgetBytes = memoryBudgetBytes;
    this.defaultMemoryBytes = defaultMemoryBytes;
    this.now = now;
    this.cpus = cpus;
    this.availableParallelism = availableParallelism;
    this.kill = kill;
    this.startOf = startOf;
    // null means UNKNOWN: read-only classification (status/reapable/inspect) reports it as
    // such and fresh admission refuses with TEST_RESOURCE_ADMISSION_PID_SCOPE_UNKNOWN.
    this.currentPidScope = projectObserved.observePidScope(observeScope);
    this.fs = fsImpl;
    this.kernelAdmission = kernelAdmission === true;
    // How many LIVE holders of the legacy `.admission`
    // dir this instance has seen whose owner record carries no
    // `admissionProtocol` stamp -- i.e. brokers from older trees.
    // Process lifetime; reported by `status`. The dir claim can be retired
    // after 7 consecutive days at 0, in a separate design.
    this.legacyAdmissionSightings = 0;
    // slot number -> release() for every slot THIS instance currently holds.
    this._heldSlots = new Map();
    // last two sampleIdleCores() results, oldest first.
    this._idleHistory = [];
    this._lastSampleAt = null;
    // Armed by _onSlotReleased()
    // when the last two samples were both < holdIdleCores; while now() is
    // before this, acquire()/acquireUpTo() treat idle admission as failed for
    // any slot beyond this instance's floor, regardless of a fresh sample.
    this._holdOffUntil = 0;
    // Slot/token dir paths already logged as unreadable (once each).
    this._unreadableWarned = new Set();
    // leaseId -> { cpuSlots, released } for every lease this instance
    // logged a grant for and has not closed yet, so releaseAll() can close them all.
    this._loggedLeases = new Map();
    // The private, per-INSTANCE pending
    // -admission FIFO. Entries here are NOT global REQUESTED rows: at most one
    // of them at a time is dispatched to the existing global admission loop
    // (this._localAcquireActive), so N simultaneous acquires on one instance
    // are one pending global acquire instead of N. The private turn is
    // released when that entry's admission SETTLES -- never when a granted
    // lease is released, which would serialize execution and deadlock
    // acquireUpTo growth.
    this._localAcquireQueue = [];
    this._localAcquireActive = null;
  }

  held() {
    return this._heldSlots.size;
  }

  // Delegates to test-host-sample with this instance's sampleMs/cpus, and
  // records the result into the two-sample hysteresis window shouldRelease()
  // and _idleGateSatisfied() consult.
  async sampleIdleCores() {
    const value = await S.sampleIdleCoresImpl({ sampleMs: this.sampleMs, cpus: this.cpus });
    this._idleHistory.push(value);
    if (this._idleHistory.length > 2) this._idleHistory.shift();
    this._lastSampleAt = this.now();
    return value;
  }

  // "Reuse the last sample if
  // <= 1s old" -- avoids re-sampling (a real sampleMs-long wait) once per
  // waiting acquirer when several decisions land in the same instant.
  async _recentIdleSample() {
    if (this._lastSampleAt !== null && this._idleHistory.length && (this.now() - this._lastSampleAt) <= RECENT_SAMPLE_MS) {
      return this._idleHistory[this._idleHistory.length - 1];
    }
    return this.sampleIdleCores();
  }

  // True while a release-triggered hold-off window is active (see
  // _onSlotReleased).
  // shouldRelease() is no longer "should I give this slot back" -- the
  // idle-admission gate now lives directly inside acquire()/acquireUpTo(),
  // and this is the pause those gates consult; the scheduler makes no direct
  // call to it.
  shouldRelease() {
    return this._holdOffUntil !== 0 && this.now() < this._holdOffUntil;
  }

  // The one predicate both acquire() (beyond floor) and acquireUpTo()'s
  // opportunistic growth consult: not in a post-release hold-off, AND a
  // (possibly cached) idle sample clears admitIdleCores.
  async _idleGateSatisfied() {
    if (this.shouldRelease()) return false;
    const idle = await this._recentIdleSample();
    return idle >= this.admitIdleCores;
  }

  // Arms the hold-off window (one pollMs) whenever the last two idle samples
  // were both below holdIdleCores -- called on every slot release, regardless
  // of how many slots this instance still holds.
  _onSlotReleased() {
    if (this._idleHistory.length >= 2 && this._idleHistory.every((value) => value < this.holdIdleCores)) {
      this._holdOffUntil = this.now() + this.pollMs;
    }
  }

  _slotPath(n) {
    return path.join(this.dir, String(n));
  }

  _tokenPath(name) {
    return path.join(this.dir, 'tokens', name);
  }

  _isAlive(pid) {
    return projectObserved.isAliveWith(this.kill, pid);
  }

  // A queued/physical row is "alive" only when its recorded PID is
  // provably in THIS observer's domain AND that PID exists. A foreign or unknown-scope row
  // is retained WITHOUT any kill probe -- ESRCH read in another namespace is not evidence
  // that the recorded owner is gone, so it is never treated as dead and never dropped.
  _requestAlive(item) {
    if (!S.samePidScope(this.currentPidScope, item && item.pidScope)) return true;
    return this._isAlive(item.pid);
  }

  // The ONE refusal for an unobservable own scope. It is thrown BEFORE
  // any filesystem mutation on the fresh-claim and admission-lock entry points, so a host
  // whose PID domain cannot be observed produces no uncleanaable reservation at all.
  _requirePidScope() {
    if (this.currentPidScope === null) throw projectObserved.pidScopeUnknownError();
  }

  // A stamp is stale (and
  // reapable) once it's older than maxLeaseAgeMs, independent of pid liveness
  // -- the pid-reuse backstop.
  _isStale(data) {
    if (!data || typeof data.since !== 'string') return false;
    const since = Date.parse(data.since);
    if (!Number.isFinite(since)) return false;
    return (this.now() - since) > this.maxLeaseAgeMs;
  }

  // "absent" and
  // "unreadable" are NOT the same fact. Only ENOENT means "no owner" (=> the
  // slot is free); any other read failure (EMFILE under a loaded host, EACCES,
  // a torn/corrupt stamp) means we simply do not know who holds it -- and
  // treating that as "free" is how a LIVE sibling's claim gets reaped and the
  // same port block handed to two processes. Everything but ENOENT therefore
  // reads as the UNREADABLE sentinel, which no removal path may act on.
  _readOwner(ownerFile) {
    let raw;
    try {
      raw = this.fs.readFileSync(ownerFile, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      return S.UNREADABLE;
    }
    try {
      // The physical stamp on disk is an envelope; this reader unwraps the
      // 'owner' kind (a flat legacy record reads as itself). A supported envelope whose
      // payload is invalid, and every unsupported/malformed/wrong-kind envelope, is
      // UNREADABLE -- never FREE, so no removal path may act on it.
      const data = S.decodeBrokerRecord(JSON.parse(raw), 'owner');
      if (!projectObserved.isValidPid(data?.pid)) return S.UNREADABLE;
      return data;
    } catch {
      /* handled: a torn/corrupt stamp is "unknown holder", never "free" -- the
         sentinel is the disposition, and _reapIfDead logs it once per slot */
      return S.UNREADABLE;
    }
  }

  // At most one line per slot path per broker instance -- an unreadable stamp
  // that persists would otherwise log on every claim scan (capacity times per
  // lease grant).
  _warnUnreadableOnce(dirPath) {
    if (this._unreadableWarned.has(dirPath)) return;
    this._unreadableWarned.add(dirPath);
    process.stderr.write(`[slot-broker] owner stamp unreadable, refusing to reap: ${dirPath}\n`);
  }

  // Staging and tombstone containers REUSE one fixed
  // name per process instead of minting a fresh random name per operation.
  // Every mkdtemp name is a path fseventsd has never seen, and the broker was
  // a large share of all new unique paths on this host. One name per
  // process lifetime costs one path per process instead of two per claim.
  // mkdirSync is the atomic allocator: EEXIST means a predecessor with this pid
  // (or a container the restore path below deliberately retained) still owns
  // the name, in which case THIS call falls back to today's mkdtemp name --
  // exactly the documented fallback, never a silent reuse of someone's dir.
  _stagingDir(parent, prefix) {
    const fixed = path.join(parent, `${prefix}${process.pid}`);
    try {
      this.fs.mkdirSync(fixed);
      return fixed;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    return this.fs.mkdtempSync(path.join(parent, `${prefix}${process.pid}-`));
  }

  // The body moved verbatim to parts/01-project-observed.js (it carries the
  // added pidScope identity check); the method stays a thin delegate.
  _ownerRecordsEqual(a, b) { return projectObserved.ownerRecordsEqual(a, b); }

  // Never rm a dir without
  // re-reading owner.json IMMEDIATELY before removing and requiring it to
  // still equal `expectedRecord` (the record the removal decision -- reap or
  // release -- was made on). A concurrent claimant may have already
  // reaped-and-reclaimed the dir, or (for release) a stamp mismatch means
  // this isn't the same claim this instance thinks it holds; either way, do
  // nothing rather than delete someone else's live claim.
  //
  // The removal itself is NOT `rmSync(dirPath,
  // {recursive:true})` -- that unlinks owner.json first and THEN rmdir's the
  // (now transiently EMPTY) directory as two separate syscalls, and POSIX
  // rename() onto an EMPTY directory SUCCEEDS (unlike onto a non-empty one).
  // A concurrent `_claimDir`'s renameSync(tmp, dirPath) landing in that
  // window would silently replace the disappearing dir -- the two-holder
  // path (found by debugging, before this dedicated fix
  // existed). Instead: atomically renameSync(dirPath, <a uniquely-named
  // tombstone>) FIRST -- this is a single syscall, so dirPath is either
  // still-fully-formed or already gone from that path, never briefly empty
  // there -- then rmSync the tombstone (now private to this call; no one
  // else can be racing to claim ITS path).
  _verifiedRemove(dirPath, expectedRecord) {
    const current = this._readOwner(path.join(dirPath, 'owner.json'));
    if (!this._ownerRecordsEqual(current, expectedRecord)) return projectObserved.releaseRefused('record-mismatch', dirPath, current, expectedRecord);
    // Keep the renamed lease under a freshly created private container. The
    // outer container's mtime is new even when the lease directory is old, so
    // another worktree's age-only .dead-* sweeper cannot unlink it between our
    // rename and the verification read. Touching the lease after rename would
    // retain the same TOCTOU against those older sweepers.
    let tombstoneDir;
    try {
      // One fixed `.dead-<pid>` name per process; the restore-failure path
      // below RETAINS its container, so the next call finds EEXIST and falls
      // back to a fresh mkdtemp name for that call.
      tombstoneDir = this._stagingDir(path.dirname(dirPath), '.dead-');
    } catch {
      return projectObserved.releaseRefused('staging', dirPath);
    }
    const tombstone = path.join(tombstoneDir, 'lease');
    try {
      this.fs.renameSync(dirPath, tombstone);
    } catch (error) {
      // Our own container is NOT known to be empty, so it is disposed
      // NON-recursively -- rmdirSync removes it only while it really is empty
      // and retains anything unexpected for owner-aware cleanup.
      try { this.fs.rmdirSync(tombstoneDir); } catch { /* retained, never recursively unlinked */ }
      // ENOENT alone is not a completed removal: the rename can also fail
      // ENOENT because the destination parent vanished, leaving the claim
      // exactly where it was. Only a really-absent dirPath, observed through
      // lstat, means someone else already removed/reclaimed it; anything else
      // (including a stat we could not complete) leaves dirPath alone.
      if (error?.code !== 'ENOENT') return projectObserved.releaseRefused(`rename-${error?.code || 'unknown'}`, dirPath);
      try {
        this.fs.lstatSync(dirPath);
        return projectObserved.releaseRefused('present-after-enoent', dirPath);
      } catch (observed) {
        return observed?.code === 'ENOENT';
      }
    }
    // Re-read the exact renamed lease. If a newer owner was displaced between
    // our first compare and rename, restore it before touching the container.
    const displaced = this._readOwner(path.join(tombstone, 'owner.json'));
    if (!this._ownerRecordsEqual(displaced, expectedRecord)) {
      let restored = false;
      try {
        this.fs.renameSync(tombstone, dirPath);
        restored = true;
      } catch {
        // Do not remove the container here: it still protects a live displaced
        // lease until a later owner-aware recovery can inspect it.
        process.stderr.write(`[slot-broker] displaced live owner pid=${displaced && displaced.pid} slot=${dirPath}\n`);
      }
      if (restored) {
        try { this.fs.rmdirSync(tombstoneDir); } catch { /* retained, never recursively unlinked */ }
      }
      return projectObserved.releaseRefused('displaced', dirPath, displaced, expectedRecord);
    }
    try {
      // Both the container and its lease are ours only after the matching read.
      this.fs.rmSync(tombstoneDir, { recursive: true, force: true });
    } catch {
      /* a failed removal may leave a populated container behind; age alone
         cannot authorize deleting it, so it remains for owner-aware recovery */
    }
    projectObserved.releaseBoundPortBlock.call(this, dirPath, expectedRecord);
    return true;
  }

  // The sweep body moved verbatim to parts/01-project-observed.js (fleet-merge file-size freeze);
  // the method stays a thin delegate because callers and tests use it.
  _sweepStaleStaging(parent) { return projectObserved.sweepStaleStaging.call(this, parent); }

  // The ONE classifier moved verbatim to parts/01-project-observed.js, where it
  // decides the recorded PID domain BEFORE any PID/registry/age observation.
  _reapability(dirPath) { return projectObserved.reapability.call(this, dirPath); }

  // The SIGTERM->grace->SIGKILL step for an orphan-past-deadline holder.
  // A thin delegate, exactly like _reapability, so the async path lives in parts/01.
  _reapOrphanPastDeadline(dirPath) { return projectObserved.reapOrphanPastDeadline.call(this, dirPath); }
  // The automatic orphan reap the admission wait loop fires.
  _reapOrphansOnWaitPath() { return projectObserved.reapOrphansOnWaitPath.call(this); }

  _reapIfDead(dirPath) {
    const verdict = this._reapability(dirPath);
    if (verdict.state === 'UNREADABLE') {
      this._warnUnreadableOnce(dirPath);
      return false;
    }
    if (verdict.state !== 'REAPABLE') return false;
    // An orphan-past-deadline holder Frees its port block only
    // after its recorded groups are terminated. This synchronous sweep cannot
    // wait the SIGTERM grace, so it never removes such a holder -- the async
    // reap path (_reapOrphanPastDeadline / static reap) owns it, and the holder
    // stays visible to `status --reapable` until an operator reaps it.
    if (verdict.reason === 'orphan-past-deadline') return false;
    const removed = this._verifiedRemove(dirPath, verdict.data);
    // A holder that dies never calls its own release, so the grant log
    // would show its lease open forever and inflate the concurrency numbers. The reap is that
    // lease's end: log it under the REAPED record's own role and requestId (the lease id every
    // grant row of that lease already carries), with `reason: 'reaped'` so a reader can tell it
    // apart from a release the holder performed. Only a removal that actually happened is logged.
    // A record that carries no `role` key predates the ledger (or was hand-written by a fixture):
    // its lease has no grant row to close, so the reap writes nothing at all -- the directory stays
    // exactly as the reaper found it.
    if (removed && verdict.data && Object.prototype.hasOwnProperty.call(verdict.data, 'role')) {
      this._logSlotEvent('release', {
        cpuSlots: 1,
        leaseId: verdict.data.requestId || null,
        role: typeof verdict.data.role === 'string' ? verdict.data.role : null,
        reason: 'reaped',
      });
      if (verdict.data.requestId) this._loggedLeases.delete(verdict.data.requestId);
    }
    return true;
  }

  // Atomic claim by rename, not
  // mkdir-then-stamp. Stage owner.json inside a private mkdtemp'd dir, THEN
  // renameSync it into place -- rename onto an existing (non-empty) directory
  // fails atomically (EEXIST/ENOTEMPTY/EPERM depending on platform), so
  // dirPath is either fully-formed-and-stamped or it was never claimed by
  // this call. Returns the owner record on success, null on failure -- never
  // returns a truthy result for an unstamped claim.
  _claimDir(dirPath, ownerSnapshot) {
    // A fresh claim under an unobservable scope is refused HERE, before
    // the first mkdir/sweep/staging write, and carries the typed admission code.
    this._requirePidScope();
    const parent = path.dirname(dirPath);
    try {
      this.fs.mkdirSync(parent, { recursive: true });
    } catch {
      /* expected: the parent may already exist, or a sibling claim is racing us to create it */
    }
    this._sweepStaleStaging(parent);
    // An OCCUPIED target is refused BEFORE staging. Until now
    // every probe of a held slot created a whole `.claim-*` staging directory
    // (mkdtemp + owner.json) and deleted it again just to discover the slot was
    // taken -- `_scanForSlot` probes up to `capacity` slots per willing poll, for
    // every waiter, every poll.
    //
    // This read is ADVISORY ONLY: it can be stale the instant after it is taken,
    // so it never grants anything. The mkdtemp+renameSync below stays the atomic
    // race guard it always was, and this early return fires only for a stamp that
    // PARSES with a LIVE pid -- a missing/unreadable stamp still takes the full
    // staging path (an empty or unreadable dir must never be treated as held).
    // A stale-but-live stamp keeps its other reap paths (the throttled
    // _reapIfDead scan every fair transaction already runs over every slot).
    // The occupancy read is only a shortcut, and it is only taken for a
    // stamp whose domain this observer can compare AND whose pid is alive here -- a foreign
    // or unknown-scope stamp is never probed by it. The renameSync below stays the atomic
    // race guard, so that row is still refused (it occupies a non-empty dir), never removed.
    const occupied = this._readOwner(path.join(dirPath, 'owner.json'));
    if (occupied && occupied !== S.UNREADABLE && S.samePidScope(this.currentPidScope, occupied.pidScope) && this._isAlive(occupied.pid)) return null;
    let tmp;
    try {
      // One fixed `.claim-<pid>` name per process (mkdtemp only on EEXIST).
      tmp = this._stagingDir(parent, '.claim-');
    } catch {
      return null;
    }
    const record = {
      pid: ownerSnapshot.pid,
      ppid: ownerSnapshot.ppid,
      worktree: ownerSnapshot.worktree,
      phase: ownerSnapshot.phase,
      since: new Date(this.now()).toISOString(),
      // Stamped from the OBSERVER (this.currentPidScope), never from the
      // snapshot/caller, so a record can always be compared against the domain that wrote
      // it. Additive key: nothing else about the record changes.
      pidScope: this.currentPidScope,
      resource: ownerSnapshot.resource || { cpuSlots: 1, memoryBytes: this.defaultMemoryBytes },
      resourceVersion: 2,
      // The physical producer stamps the approved V2 delegation tag beside its existing
      // resource version, so a descriptor minted from a REAL grant can be validated against the
      // ACTUAL on-disk record. Additive metadata only: physical mutation, reaping, capacity,
      // queue, token ordering and every policy above are untouched.
      delegationVersion: 2,
      delegationNonce: this.owner.delegationNonce,
      tenantId: ownerSnapshot.tenantId,
      runId: ownerSnapshot.runId,
      requestId: ownerSnapshot.requestId,
      // The landing role travels ON the physical claim, so a lease this
      // process REAPS (its holder died and never released) can be closed in the grant log under the
      // HOLDER's own role instead of the reaper's. Additive: every record this tree writes gains it,
      // and no admission/removal decision reads it.
      role: this.role,
      family: this.family, // The gate-run family travels on the physical claim too.
      processRegistry: ownerSnapshot.processRegistry,
      // A lease that DECLARES how much load it owns (tools/host-load.js: burners)
      // carries that count in its own owner.json, so `status`/the token dir name the holder.
      // Additive metadata only -- absent for every owner that does not declare it, so no
      // existing record changes shape and no admission/removal decision reads it.
      ...(ownerSnapshot.burners === undefined ? {} : { burners: ownerSnapshot.burners }), ...(ownerSnapshot.background === true ? { background: true } : {}), // The same additive shape for the background identity -- a background/nightly claim is self-describing, every other claim carries no such key.
      // Written for the `.admission` claim ONLY, so a
      // new broker can tell a peer from this protocol (2 = kernel lock + dir)
      // apart from a broker on a tree older than this stamp (1 = the mkdir dir claim
      // alone, unstamped on trees that predate this field). Additive: no other
      // record gains a key, and nothing in the claim/reap decision reads it.
      ...(path.basename(dirPath) === '.admission' ? { admissionProtocol: this.kernelAdmission ? 2 : 1 } : {}),
    };
    try {
      // The producer writes the versioned ON-DISK envelope, whose top
      // level has no pid/ppid, so an older reader's pid check fails closed (UNREADABLE)
      // instead of reaping a live claim by the rules of a tree this one cannot change.
      this.fs.writeFileSync(path.join(tmp, 'owner.json'), JSON.stringify(S.encodeBrokerRecord(record, 'owner')));
    } catch {
      try { this.fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup of our own staging dir */ }
      return null;
    }
    try {
      this.fs.renameSync(tmp, dirPath);
      return record;
    } catch (error) {
      try { this.fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup of our own staging dir */ }
      // Someone else already holds dirPath -- opportunistically reap it if
      // its owner is dead/stale so a LATER retry (by anyone) can claim it.
      // This call never itself returns a claim; the outer wait loop retries.
      void error;
      this._reapIfDead(dirPath);
      return null;
    }
  }

  // `capacity` defaults to this.capacity (port-bearing range) but a
  // port-less caller passes capacityFor(request) so growth can claim
  // directory slots beyond MAX_PORT_SLOTS.
  _scanForSlot(ownerSnapshot, startIdx, capacity = this.capacity) {
    for (let i = 0; i < capacity; i += 1) {
      const n = (startIdx + i) % capacity;
      const record = this._claimDir(this._slotPath(n), ownerSnapshot);
      if (record) return { slot: n, record };
    }
    return null;
  }

  // The holder list moved verbatim to parts/01-project-observed.js; an
  // uncomparable row there reads UNKNOWN instead of "(dead)" and is never probed.
  _listHoldersDetailed() { return projectObserved.listHoldersDetailed.call(this); }

  // A debugging discovery while rewriting the real-process
  // tests: this timer must stay REF'd. acquire()'s poll-retry loop is a
  // BLOCKING wait the caller is actively awaiting -- if this were unref'd and
  // it happened to be the only thing keeping a process's event loop alive
  // (e.g. every other in-flight task in that process is also mid-poll), Node
  // would consider the process "done" and exit(0) while the acquire() call is
  // still pending, silently abandoning it. Verified: with `timer.unref()`
  // here, a bare `node forkedWorker.js` process contending for a scarce slot
  // would exit successfully before ever being granted one.
  _sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      let onAbort;
      /* deadline-exempt: the broker's fixed pollMs retry cadence for a host slot, not a recovery/resume deadline; bounded by the caller's own AbortSignal */
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      if (signal) {
        onAbort = () => {
          clearTimeout(timer);
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  // No clamp needed here any more -- capacity itself is
  // clamped to MAX_PORT_SLOTS in the constructor, so every valid `slot`
  // (0..this.capacity-1) already has a unique, in-range port block.
  _portsFor(slot) {
    const start = PORT_BASE + PORT_BLOCK_SIZE * slot;
    return { start, end: start + PORT_BLOCK_SIZE - 1 };
  }


  _memoryUsed() {
    let total = 0;
    let entries = [];
    try { entries = this.fs.readdirSync(this.dir); } catch (error) { return error.code === 'ENOENT' ? 0 : Infinity; }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      this._reapIfDead(path.join(this.dir, entry));
      const data = this._readOwner(path.join(this.dir, entry, 'owner.json'));
      if (data && data !== S.UNREADABLE) total += data.resourceVersion === 2 && Number.isSafeInteger(data.resource?.memoryBytes) && data.resource.memoryBytes >= 0 ? data.resource.memoryBytes : this.defaultMemoryBytes;
      else if (data === S.UNREADABLE) total += this.defaultMemoryBytes;
    }
    return total;
  }

  // Capacity for a lease bearing a port block
  // (local-server/browser/platform-service -- `resourceVector.ports !==
  // false`) stays MAX_PORT_SLOTS-clamped (this.capacity, set in the
  // constructor); a port-LESS lease (pure/filesystem/sqlite-writer,
  // `resourceVector.ports === false`) may grow to the host's full physical
  // core count. Growth is still gated one slot at a time by
  // _idleGateSatisfied() in acquire()/acquireUpTo() -- this only raises the
  // ceiling, it never admits past the idle gate or below the floor of 1.
  capacityFor(resourceVector = {}) {
    if (resourceVector && resourceVector.ports === false) {
      return Math.max(this.floor, this.availableParallelism());
    }
    return this.capacity;
  }

  // The grant/release ledger. ONE row per grant and per release, appended to
  // `<brokerDir>/grant-log/<YYYY-MM-DD>.jsonl`, so `land stats --json` can report what the landing queue
  // held (`slots.landingP90Concurrent` / `landingMaxConcurrent` / `landingWaitP90Ms`). BEST EFFORT: a write
  // failure is REPORTED once per instance and never fails an acquire -- evidence about admission, never a
  // condition of it. Retention is an open question (contexts/ keeps its own prune; no sweep invented here).
  _logSlotEvent(event, { cpuSlots = 1, waitMs = null, leaseId = null, role, reason = null } = {}) {
    try {
      const dir = path.join(this.dir, GRANT_LOG_DIR);
      this.fs.mkdirSync(dir, { recursive: true });
      // The REAL wall clock, deliberately not `this.now()`: the injected clock is a scheduling input
      // (a fake clock advances by 50 ms per READ in the fixtures), and telemetry must not consume a
      // step of it or write 1970 timestamps under a pinned clock.
      const at = new Date(Date.now()).toISOString();
      const row = {
        at,
        event,
        // A reap row names the REAPED record's role (the holder's), never the reaper's own.
        role: role === undefined ? this.role : role,
        tenantId: this.tenantId,
        runId: this.runId,
        pid: this.owner.pid,
        cpuSlots,
        leaseId,
        ...(event === 'grant' ? { waitMs: Number.isFinite(waitMs) ? waitMs : null } : {}),
        ...(reason ? { reason } : {}),
      };
      this.fs.appendFileSync(path.join(dir, `${at.slice(0, 10)}.jsonl`), `${JSON.stringify(row)}\n`);
    } catch (error) {
      /* REPORT: the grant log is telemetry -- name the failure (once per instance) and admit anyway */
      if (!this._grantLogWarned) {
        this._grantLogWarned = true;
        process.stderr.write(`[slot-broker] grant log write failed: ${error?.message || error}\n`);
      }
    }
  }

  // ONE release row per lease, whatever path gave it back. `leaseId` is
  // the lease's own identity -- the physical claim's `requestId`, the SAME value the reap path reads
  // back out of the removed owner.json -- so the reader can close exactly the lease the row names.
  _logReleaseOnce(leaseId) {
    const entry = this._loggedLeases.get(leaseId);
    if (!entry || entry.released) return;
    entry.released = true;
    this._loggedLeases.delete(leaseId);
    this._logSlotEvent('release', { cpuSlots: entry.cpuSlots, leaseId });
  }

  // Wrap ONE lease so its grant is logged now and its release is logged exactly once,
  // however many times release() is called (release is idempotent by contract). A failed release is
  // still a release ATTEMPT, and is still logged -- the row is about what admission handed out. The
  // lease is remembered until it is released, so releaseAll() (a pool or process giving up) can close
  // every lease still open.
  _loggedLease(lease, waitMs = null) {
    if (!lease) return lease;
    const cpuSlots = Array.isArray(lease.slots) ? Math.max(1, lease.slots.length) : 1;
    const leaseId = lease.records?.[0]?.record?.requestId || crypto.randomUUID();
    this._logSlotEvent('grant', { cpuSlots, waitMs, leaseId });
    this._loggedLeases.set(leaseId, { cpuSlots, released: false });
    const originalRelease = lease.release;
    lease.release = () => {
      const complete = originalRelease();
      this._logReleaseOnce(leaseId);
      return complete;
    };
    return lease;
  }

  _resourceRequest(resource = {}) {
    const cpuSlots = resource.cpuSlots === undefined ? 1 : resource.cpuSlots;
    const memoryBytes = resource.memoryBytes === undefined ? this.defaultMemoryBytes : resource.memoryBytes;
    // Unclassified callers (no `resource.ports`) default to port-bearing --
    // the earlier behaviour -- so an un-migrated caller's cpuSlots ceiling
    // and directory range are unchanged.
    const ports = resource.ports === undefined ? true : !!resource.ports;
    const cap = this.capacityFor({ ports });
    if (!Number.isSafeInteger(cpuSlots) || cpuSlots < 1 || cpuSlots > cap) throw new Error(`HostSlotBroker: cpuSlots must be an integer in [1, ${cap}]`);
    if (!Number.isSafeInteger(memoryBytes) || memoryBytes < 1) throw new Error('HostSlotBroker: memoryBytes must be a positive integer');
    if (memoryBytes > this.memoryBudgetBytes) throw new Error(`HostSlotBroker: requested memoryBytes ${memoryBytes} exceeds budget ${this.memoryBudgetBytes}`);
    return { cpuSlots, memoryBytes, ports };
  }
  _ownerSnapshot(phase, resource, requestId = null) {
    return {
      pid: this.owner.pid,
      ppid: this.owner.ppid,
      worktree: this.owner.worktree,
      phase: phase !== undefined ? phase : this.owner.phase,
      resource,
      tenantId: this.tenantId,
      runId: this.runId,
      // A physical lease identity must be unique even for legacy/direct
      // callers that have no durable queue request.  pid+clock alone aliases
      // same-process fake-clock tests and can release a replacement lease.
      requestId: requestId || crypto.randomUUID(),
      processRegistry: this.owner.processRegistry,
      // Passed through to the on-disk record by _claimDir -- see its comment.
      burners: this.owner.burners, background: this.owner.background, // The holder's background identity, so a PHYSICAL CLAIM is self-describing (_claimDir spreads it exactly like `burners`; absent for every non-background owner).
    };
  }

  static _checkAbort(signal) {
    if (signal && signal.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
  }

  // The held-slot entry is
  // dropped ONLY when the removal actually happened. _verifiedRemove returns
  // false for any non-ENOENT renameSync failure (EBUSY/EACCES, a TMPDIR
  // remounted read-only mid-run) -- dropping the entry there left the slot dir
  // on disk stamped with this still-alive pid: unreclaimable by _reapIfDead
  // until maxLeaseAgeMs and no longer tracked by anyone who could retry. Now
  // the entry survives and the next release (or the process-exit release hook)
  // retries it. Returns whether the slot was actually given back.
  _releaseSlot(n, record) {
    const removed = this._verifiedRemove(this._slotPath(n), record);
    if (!removed) return false;
    this._heldSlots.delete(n);
    this._onSlotReleased();
    return true;
  }

  _releaseToken(name, record) {
    this._verifiedRemove(this._tokenPath(name), record);
  }

  // All admission paths use this synchronous transaction. No await occurs while
  // its owner-stamped lock is held, and an unavailable resource rolls back the
  // entire claim. This also serializes RAM checks between separate processes.
  // At most one reap sweep per REAP_INTERVAL_MS per process; the first call always
  // sweeps. Callers pass the poll's own timestamp so fake clocks stay coherent.
  _shouldReap(now) {
    if (this._lastReapAt !== undefined && (now - this._lastReapAt) < REAP_INTERVAL_MS && now >= this._lastReapAt) return false;
    this._lastReapAt = now;
    return true;
  }

  // True only when the kernel-lock protocol is configured AND the
  // injected fs can actually hold a descriptor. A fake fs that lacks
  // openSync/fstatSync/lstatSync/closeSync falls back to the legacy mkdir path
  // rather than crashing the broker.
  _kernelAdmissionUsable() {
    return this.kernelAdmission
      && typeof this.fs.openSync === 'function'
      && typeof this.fs.fstatSync === 'function'
      && typeof this.fs.lstatSync === 'function'
      && typeof this.fs.closeSync === 'function';
  }

  // One non-blocking O_EXLOCK attempt on `.admission.lock`.
  // Returns the held fd, or null when another process (or this process -- a
  // second O_EXLOCK open of the same file from one process also returns
  // EAGAIN) holds it. Any other errno is a real failure and propagates.
  _tryAdmissionKernelLock(lockFile) {
    let fd;
    try {
      fd = this.fs.openSync(lockFile, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NONBLOCK | O_EXLOCK_DARWIN, 0o600);
    } catch (error) {
      if (error && (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK')) return null;
      throw error;
    }
    // (the packages/shared/sqlite-write-lock.js _fence pattern): the lock is on the
    // FILE, not the path. If someone unlinked and recreated the path between our
    // open and this read, the fd names a different inode than the path does and
    // holding it excludes nobody -- close it and count this as a busy attempt.
    let same = false;
    try {
      same = this.fs.fstatSync(fd).ino === this.fs.lstatSync(lockFile).ino;
    } catch {
      /* expected: the path was unlinked under us -- the fd is not the current
         file, so this attempt holds nothing and is treated as busy */
    }
    if (!same) {
      try { this.fs.closeSync(fd); } catch { /* expected: the OS releases it at process exit regardless */ }
      return null;
    }
    return fd;
  }

  // Bounded jittered retries around _tryAdmissionKernelLock, with exactly the
  // constants the mkdir lock uses (LOCK_TRIES / LOCK_RETRY_*_MS): a lost race
  // becomes a short wait instead of a skipped poll, and a null return is the
  // same "lock miss" the caller already handles.
  _acquireAdmissionKernelLock(lockFile) {
    let fd = this._tryAdmissionKernelLock(lockFile);
    for (let attempt = 1; fd === null && attempt < LOCK_TRIES; attempt += 1) {
      projectObserved.sleepSync(LOCK_RETRY_MIN_MS + Math.floor(Math.random() * LOCK_RETRY_JITTER_MS));
      fd = this._tryAdmissionKernelLock(lockFile);
    }
    return fd;
  }

  // A `.admission` owner record with no `admissionProtocol`
  // stamp was written by a broker from a tree older than this change -- the
  // population the retained dir claim exists to exclude. Count the LIVE ones
  // this instance observes; `status` prints the running total, and the dir claim
  // can be retired after 7 consecutive days at 0, in a separate design.
  _observeLegacyAdmissionHolder(lockPath) {
    const current = this._readOwner(path.join(lockPath, 'owner.json'));
    if (!current || current === S.UNREADABLE) return;
    if (current.admissionProtocol !== undefined) return;
    // This is a PID probe on a row written by another process, so it is only
    // taken for a domain this observer can compare -- a foreign or unknown-scope row is not
    // counted (and never probed). Legacy rows stay comparable off Linux, so the pre-scope
    // count is unchanged there.
    if (!S.samePidScope(this.currentPidScope, current.pidScope)) return;
    if (!this._isAlive(current.pid)) return;
    this.legacyAdmissionSightings += 1;
  }

  _withAdmissionLock(phase, request, fn) {
    // The admission transaction is a fresh admission: under an
    // unobservable own scope it refuses BEFORE the first filesystem mutation (including the
    // pending-release replay below), so no transaction can stamp a record its own domain
    // could never prove dead. Read-only classification never comes through here.
    this._requirePidScope();
    for (const release of [...this._pendingReleases]) release();
    const owner = this._ownerSnapshot(phase, request);
    const lockPath = path.join(this.dir, '.admission');
    if (this._pendingAdmissionRelease) {
      if (!this._verifiedRemove(lockPath, this._pendingAdmissionRelease)) return null;
      this._pendingAdmissionRelease = null;
    }
    // On darwin the KERNEL lock is taken first and the
    // legacy mkdir dir claim stays INSIDE it, so a broker from an older tree --
    // which knows only the mkdir -- is still excluded. The order is never
    // reversed: a new broker holding the dir while waiting on the kernel lock
    // could deadlock against another new broker. A losing kernel-lock attempt
    // touches no path at all, which is the whole point.
    const useKernel = this._kernelAdmissionUsable();
    let kernelFd = null;
    if (useKernel) {
      // The kernel lock is opened BEFORE the dir claim, so the broker dir
      // has to exist by then -- _claimDir used to be the thing that created it
      // on the way in. Same disposition as that call: "it may already exist, or
      // a sibling process is racing us to create it" is not a failure.
      try {
        this.fs.mkdirSync(this.dir, { recursive: true });
      } catch {
        /* expected: the dir may already exist, or a sibling claim is racing us to create it */
      }
      kernelFd = this._acquireAdmissionKernelLock(path.join(this.dir, ADMISSION_KERNEL_LOCK));
      if (kernelFd === null) return null;
      // Whatever legacy holder is in the dir RIGHT NOW is observed
      // before we claim it (our own record carries the stamp, so a peer new
      // broker is never counted).
      this._observeLegacyAdmissionHolder(lockPath);
    }
    try {
      // A mkdir-race lock has no fairness: on a quiet
      // host, one acquire loop can lose the race repeatedly and never register
      // ("no attempt reached selection yet"), then died at the 120 s admission
      // budget with 9 of 14 slots free. Bounded jittered retries turn a lost race
      // into a short wait instead of a skipped poll.
      let lock = this._claimDir(lockPath, owner);
      for (let attempt = 1; !lock && attempt < LOCK_TRIES; attempt += 1) {
        projectObserved.sleepSync(LOCK_RETRY_MIN_MS + Math.floor(Math.random() * LOCK_RETRY_JITTER_MS));
        lock = this._claimDir(lockPath, owner);
      }
      if (!lock) return null;
      try {
        return fn();
      } finally {
        if (!this._verifiedRemove(lockPath, lock)) this._pendingAdmissionRelease = lock;
      }
    } finally {
      if (kernelFd !== null) {
        try { this.fs.closeSync(kernelFd); } catch { /* expected: the OS releases the lock at process exit regardless */ }
      }
    }
  }

  _tryAcquireVectorLocked(phase, request, exclusive = null, requestId = null) {
    const owner = this._ownerSnapshot(phase, request, requestId);
    const claims = [];
    let token = null;
    let lease = null;
    let committed = false;
    try {
      if (this._memoryUsed() + request.memoryBytes > this.memoryBudgetBytes) return null;
      // Check the named resource without waiting. In particular, an occupied
      // browser token must not consume CPU slots while another browser runs.
      if (exclusive) {
        token = this._claimDir(this._tokenPath(exclusive), owner);
        if (!token) return null;
      }
      // A port-less request scans the wider capacityFor() range
      // (beyond MAX_PORT_SLOTS numbered dirs); a port-bearing request keeps
      // scanning only 0..this.capacity-1, whose port blocks all fit under
      // PORT_RANGE_END (see PORT_BLOCK_SIZE/MAX_PORT_SLOTS above).
      const scanCapacity = Math.min(this.capacityFor(request), projectObserved.admissionCeiling(this, { role: this.role, background: this.owner.background })); // The per-row cpu ceiling binds the PHYSICAL claim too. A landing row is stamped `protected`, and the protected path deliberately keeps a non-fitting row selected while capacity accumulates, so `fits` alone cannot cap a verifier/train row at C - R -- the scan range is where the claim is made, and an interactive row still scans the full port-less C.
      const first = request.ports === false && scanCapacity > this.capacity ? this.capacity : Math.floor(Math.random() * scanCapacity); // port-less: scan from `capacity`, so EVERY dir above the port range is tried before the scan wraps into 0..capacity-1 (port blocks stay free for the class that needs them)
      for (let n = 0; n < request.cpuSlots; n += 1) {
        // Divide the charge over physical slots so partial cleanup continues to
        // account for the remaining reservation, without multiplying RAM by CPU.
        const memoryBytes = Math.floor(request.memoryBytes / request.cpuSlots)
          + (n < request.memoryBytes % request.cpuSlots ? 1 : 0);
        // A port-bearing candidate also has to win its 64-port block in the host registry, and
        // that block is bound to this same record (parts/01-project-observed.js#scanForPortSlot).
        const found = projectObserved.scanForPortSlot.call(this, { ...owner, resource: { cpuSlots: 1, memoryBytes, ports: request.ports } }, (first + n) % scanCapacity, scanCapacity, request.ports !== false);
        if (!found) break;
        claims.push(found);
      }
      lease = this._vectorLease(claims, exclusive, token, request);
      if (claims.length !== request.cpuSlots) return null;
      committed = true;
      return lease;
    } finally {
      if (!committed) {
        // Register even a partial vector before cleanup. A failed filesystem
        // removal remains retryable rather than becoming a live orphan stamp.
        if (!lease && (claims.length || token)) lease = this._vectorLease(claims, exclusive, token, request);
        lease?.release();
      }
    }
  }

  _tryAcquireVector(phase, request, exclusive = null) {
    return this._withAdmissionLock(phase, request, () => this._tryAcquireVectorLocked(phase, request, exclusive));
  }

  _vectorLease(claims, exclusive, token, request) {
    const remaining = new Map(claims.map((claim) => [claim.slot, claim.record]));
    const remainingBlocks = new Map(claims.filter((claim) => claim.portBlock).map((claim) => [claim.slot, claim.portBlock]));
    let pendingToken = token;
    const release = () => {
      // Do not short-circuit: a failure removing one slot must not prevent the
      // other owned slots from being released. Retry only unresolved records.
      for (const [slot, record] of [...remaining]) {
        const current = this._readOwner(path.join(this._slotPath(slot), 'owner.json'));
        const removed = current === null
          ? projectObserved.claimDirectoryIsAbsent(this.fs, this._slotPath(slot))
          : this._releaseSlot(slot, record);
        if (removed) {
          remaining.delete(slot);
          this._heldSlots.delete(slot);
        }
      }
      // Each port block is given back only once its slot dir is gone, and an
      // unresolved block is retried by the next release, exactly like a slot.
      const blocksCleared = projectObserved.releasePortBlocks.call(this, remainingBlocks, remaining);
      if (!remaining.size && pendingToken) {
        const tokenPath = this._tokenPath(exclusive);
        const current = this._readOwner(path.join(tokenPath, 'owner.json'));
        const removed = current === null
          ? projectObserved.claimDirectoryIsAbsent(this.fs, tokenPath)
          : this._verifiedRemove(tokenPath, pendingToken);
        if (removed) pendingToken = null;
      }
      const complete = !remaining.size && blocksCleared && !pendingToken;
      if (complete) this._pendingReleases.delete(release);
      else this._pendingReleases.add(release);
      return complete;
    };
    for (const { slot } of claims) this._heldSlots.set(slot, release);
    const slot = claims[0]?.slot;
    return { slot, slots: claims.map((claim) => claim.slot), records: claims.map((claim) => ({ slot: claim.slot, record: claim.record })),
      ports: slot === undefined ? null : this._portsFor(slot), resource: request, owner: { pid: this.owner.pid, ppid: this.owner.ppid, delegationNonce: this.owner.delegationNonce }, exclusive: exclusive ? { name: exclusive, owner: token } : null, release };
  }

  releaseAll() {
    const releases = new Set([...this._heldSlots.values(), ...this._pendingReleases]);
    let complete = true;
    for (const release of releases) if (!release()) complete = false;
    // This path calls the INNER release (the one `_heldSlots` records), so
    // the wrapper above never ran for these leases -- log them here, or a clean pool/process exit
    // would leave every one of them open in the grant log forever.
    for (const leaseId of [...this._loggedLeases.keys()]) this._logReleaseOnce(leaseId);
    return complete;
  }

  _queueAllocations(now = this.now()) {
    const allocations = Object.create(null);
    let entries = [];
    try { entries = this.fs.readdirSync(this.dir); } catch { return allocations; }
    const reapNow = this._shouldReap(now);
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      if (reapNow) this._reapIfDead(path.join(this.dir, entry));
      const owner = this._readOwner(path.join(this.dir, entry, 'owner.json'));
      if (!owner || owner === S.UNREADABLE) continue;
      const tenant = owner.tenantId || 'legacy';
      const current = allocations[tenant] || (allocations[tenant] = { cpuSlots: 0, memoryBytes: 0, ports: 0, lastServiceTicket: 0 });
      current.cpuSlots += 1; current.ports += Number(entry) < this.capacity ? 1 : 0; // `ports` = numbered dirs held inside the port-block range 0..capacity-1, by ANY class: a port-bearing claim can only use one of those dirs
      current.memoryBytes += Number.isSafeInteger(owner.resource?.memoryBytes) && owner.resource.memoryBytes >= 0 ? owner.resource.memoryBytes : this.defaultMemoryBytes;
    }
    return allocations;
  }

  _fairAttempt(requestId, phase, request, exclusive, { idleSatisfied = true, now = this.now() } = {}) {
    return this._withAdmissionLock(phase, request, () => {
      // Read through the sibling that also reports the exact
      // serialized form, so every write below is skipped when this transaction
      // changed nothing (an idle-gated poll, or a poll whose only mutation was
      // already-stamped state).
      const { queue, json: previousJson } = S.readQueueWithJson(this.dir, this.fs);
      // A dead requester can never acknowledge/self-claim. RUNNING records
      // are retained until their physical stamps are gone; queue age alone is
      // intentionally not a reclamation signal.
      const liveRequestIds = new Set();
      const holderPids = new Set();
      const liveTenantIds = new Set(); const backgroundClaims = []; const yieldIntentNames = []; // The live background claims, and the intent names THIS listing already returned (so the yield pass costs no extra directory read).
      let slotEntries = [];
      let siblingHolds = false; // Set below when a physical holder is a sibling phase (see ../sibling-family.js).

      try { slotEntries = this.fs.readdirSync(this.dir); } catch { /* empty broker */ }
      const reapNow = this._shouldReap(now);
      for (const entry of slotEntries) {
        if (!/^\d+$/.test(entry)) { if (isYieldIntentName(entry)) yieldIntentNames.push(entry); continue; }
        if (reapNow) this._reapIfDead(path.join(this.dir, entry));
        const owner = this._readOwner(path.join(this.dir, entry, 'owner.json'));
        if (owner && owner !== S.UNREADABLE && owner.requestId) liveRequestIds.add(owner.requestId);
        if (owner && owner !== S.UNREADABLE && Number.isInteger(owner.pid)) holderPids.add(owner.pid);
        if (owner && owner !== S.UNREADABLE && owner.tenantId) liveTenantIds.add(owner.tenantId); if (siblingFamily.holderIsSibling(owner, this.family, this.tenantId)) siblingHolds = true; if (owner && owner !== S.UNREADABLE && owner.background === true && (owner.pidScope !== this.currentPidScope || this._isAlive(owner.pid))) backgroundClaims.push(owner); // The renewal rule reads the CLAIM's own `background` field, and only a claim whose owner is not provably dead in OUR pid domain is a HELD lease (the same domain rule as _requestAlive) -- a dead holder's claim is the existing _reapIfDead path's business, never this refusal's.
      }
      // A REQUESTED row is retained unless its domain is provably ours
      // AND its pid is gone; a foreign/unknown-scope row is retained WITHOUT a kill
      // probe (see _requestAlive), so a namespace-local ESRCH never drops it.
      queue.requests = queue.requests.filter((item) => (item.state === 'RUNNING' && liveRequestIds.has(item.id)) || (item.state === 'REQUESTED' && this._requestAlive(item)));
      for (const item of queue.requests) liveTenantIds.add(item.tenantId);
      this._pruneDeadTenantPlans(queue, liveTenantIds, now);
      let mine = queue.requests.find((item) => item.id === requestId);
      if (!mine) {
        const tenantPending = queue.requests.filter((item) => item.state === 'REQUESTED' && item.tenantId === this.tenantId).length;
        if (tenantPending >= Math.max(1, this.capacity)) {
          // The row this attempt was tracking was pruned
          // since registration (dead pid, cancelled intent, ...) and the
          // same-tenant cap still refuses a fresh one. Without this, the wait
          // line falls back to "no attempt reached selection yet", which is
          // exactly the "no attempt reached selection" symptom this design
          // fixes -- the cause is knowable here, so record it.
          this._lastSelection = {
            at: now, requestId, refusedByTenantCap: true, tenantRows: tenantPending,
            usedCpu: null, rows: queue.requests.length, stalePids: 0, selected: null, mine: false,
          };
          S.writeQueue(this.dir, queue, this.fs, { previousJson });
          return null;
        }
        if (queue.requests.length >= 128) {
          const error = new Error('HostSlotBroker: admission queue is full'); error.code = 'TEST_RESOURCE_ADMISSION_QUEUE_FULL'; throw error;
        }
        const otherTenants = new Set(queue.requests.filter((item) => item.state === 'REQUESTED' && item.tenantId !== this.tenantId).map((item) => item.tenantId));
        // A fresh pending row carries the producer's own domain stamp.
        mine = { id: requestId, ticket: queue.nextTicket++, state: 'REQUESTED', tenantId: this.tenantId, runId: this.runId, pid: this.owner.pid, pidScope: this.currentPidScope, resource: request, exclusive, bypasses: 0, attemptingAt: this.now(), bypassAllowance: S.bypassAllowance(otherTenants.size), protected: this._isLandingRow, remaining: this._remainingFor(queue, this.tenantId), role: this.role, family: this.family, ...this._backgroundFields, ...projectObserved.campaignRowFields(this, now) };
        queue.requests.push(mine);
      }
      const allocations = this._queueAllocations(now); const interactiveHeld = projectObserved.interactiveHeldCpu(this); // The slots interactive leases hold right now, computed beside usedCpu so `fits`/`eligible` and the pure policy read the same numbers.
      const { cpuSlots: usedCpu, ports: usedPorts } = Object.values(allocations).reduce((sum, item) => ({ cpuSlots: sum.cpuSlots + item.cpuSlots, ports: sum.ports + (item.ports || 0) }), { cpuSlots: 0, ports: 0 }); const reserve = projectObserved.armedReserve(this, usedCpu); // The reserve is ARMED only inside it -- usedCpu >= C - R -- so OUTSIDE the reserve the verifier/landing precedence and every existing order are bit-for-bit today's; `fits`/`eligible` still cap non-interactive rows at C - R either way.
      const usedMemory = this._memoryUsed();
      const tokenAvailable = (item) => {
        if (!item.exclusive) return true;
        const tokenPath = this._tokenPath(item.exclusive); this._reapIfDead(tokenPath);
        return !this._readOwner(path.join(tokenPath, 'owner.json'));
      };
      // Per-class ceilings: the cpu term uses the host core ceiling for every class (port-less growth past MAX_PORT_SLOTS is admissible); a port-BEARING row also needs a free port block (usedPorts + cpuSlots <= this.capacity). `eligible` mirrors the same per-class cpu ceiling, so no row is ever eligible yet permanently unable to fit.
      const fits = (item) => item.resource.cpuSlots <= projectObserved.admissionCeiling(this, item) - usedCpu && (item.resource.ports === false || usedPorts + item.resource.cpuSlots <= this.capacity) && item.resource.memoryBytes <= this.memoryBudgetBytes - usedMemory && tokenAvailable(item); // The cpu term is the per-row ceiling -- C for an interactive row, C - R for every other -- so the R reserve slots stay free for interactive work.
      const eligible = (item) => item.resource.cpuSlots <= projectObserved.admissionCeiling(this, item) && item.resource.memoryBytes <= this.memoryBudgetBytes && tokenAvailable(item);
      // A head whose owner is not attempting can be granted by nobody but that
      // owner: stale attemptingAt, or a legacy row (no field) whose pid holds a
      // slot while the host has no idle core -- exactly the idle-gate state in
      // which that owner never calls _fairAttempt. Skipping it keeps free slots
      // flowing; the row keeps its ticket and bypass count for when it resumes.
      // A head that has FIT free capacity for longer than ATTEMPT_FRESH_MS and is
      // still unclaimed is provably not being attempted: an attempting owner
      // claims a fitting head on its very next poll. This is the generic signal
      // (observed: no slots held, rows queued, the
      // oldest protected head belonged to a process no longer polling). The
      // verdict extends to every queued row of that pid -- otherwise each of a
      // dead loop's rows would take its own 3 s turn at the head, so a dead
      // loop's backlog would have outlasted the 120 s admission budget).
      const expired = (item) => Number.isFinite(item.selectedAt) && (now - item.selectedAt) > ATTEMPT_FRESH_MS && fits(item);
      const stalePids = new Set(queue.requests.filter((item) => item.state === 'REQUESTED' && item.pid !== this.owner.pid && expired(item)).map((item) => item.pid));
      const stale = (item) => {
        if (item.id === requestId) return false; // the caller is attempting right now, by definition
        if (stalePids.has(item.pid)) return true;
        if (item.attemptingAt === undefined || item.attemptingAt === null) return holderPids.has(item.pid) && !idleSatisfied && item.pid !== this.owner.pid;
        return (now - item.attemptingAt) > ATTEMPT_FRESH_MS;
      }; /* The ONE renewal-refusal pass, decided RIGHT HERE (tools/test-broker-context.js#backgroundLeaseYieldRefused reads the CLAIM's own `background` field and its measured age; `S.brokerPriorityEnabled()` is the single switch read). While a REQUESTED, non-stale `verifier` row waits, a background/nightly claim past the measured cap is REFUSED RENEWAL: this broker publishes one cooperative intent per yielding tenant in its OWN directory (never a signal, never a reap, never the holder's dirs -- see backgroundYieldPass) and marks that tenant's RUNNING row, so the holder learns at its NEXT CHECK-IN and releases the host itself. Nothing is cancelled or signalled here. */ const verifierWaiting = S.brokerPriorityEnabled() && queue.requests.some((item) => item.state === 'REQUESTED' && item.role === 'verifier' && !stale(item)); const capYield = backgroundYieldPass({ dir: this.dir, fsImpl: this.fs, claims: backgroundClaims, intentNames: yieldIntentNames, now, verifierWaiting }); for (const item of queue.requests) { if (item.state === 'RUNNING' && capYield.tenants.some((tenant) => tenant.tenantId === item.tenantId)) item.yieldRequested = true; } projectObserved.stampCampaignProtection(this, queue, now); // Refresh which ONE aged campaign ticket joins the protected layer, before the pure policy ranks the queue
      const selected = S.selectRequest({ requests: queue.requests, allocations, limits: { cpuSlots: this.capacityFor({ ports: false }), memoryBytes: this.memoryBudgetBytes }, fits, eligible, stale, reserveState: { reserve, interactiveHeld } }); // The pure policy's reserve exemption reads these two numbers.
      // Wait diagnostics (read by acquire()'s periodic warning): what this attempt
      // deferred to, so a long wait names its cause instead of "capacity".
      // Was this poll deferred to a SIBLING phase of this run? (see ../sibling-family.js)
      const siblingDeferral = siblingFamily.isSiblingDeferral({ selected, family: this.family, tenantId: this.tenantId, siblingHolds });
      this._lastSelection = {
        at: now, requestId, mine: !!selected && selected.id === requestId, usedCpu, holders: holderPids.size, rows: queue.requests.length, interactiveHeld, reserve, selectedInteractive: !!selected && projectObserved.isInteractive(selected), // The reserve state the next poll's willing test and the wait line read.
        stalePids: stalePids.size, siblingDeferral,
        // Landing rows waiting now -- the wait line says sessions are held for them.
        landingWaiting: queue.requests.filter((item) => item.state === 'REQUESTED' && item.role !== null && item.role !== undefined).length,
        selected: selected ? { id: selected.id, tenantId: String(selected.tenantId || '').slice(0, 8), pid: selected.pid, protected: !!selected.protected, fits: fits(selected), selectedFor: Number.isFinite(selected.selectedAt) ? now - selected.selectedAt : 0, family: selected.family ?? null } : null,
      };
      // Persist how long the current head has been selected-but-unclaimed while it
      // fits. An expired stamp is kept (the verdict must not flip back the moment
      // another head is chosen); a row that is neither selected nor expired resets.
      for (const item of queue.requests) {
        if (item.state !== 'REQUESTED') continue;
        if (selected && item.id === selected.id && item.id !== requestId && fits(item)) { if (!Number.isFinite(item.selectedAt)) item.selectedAt = now; }
        else if (!expired(item)) item.selectedAt = null;
      }
      if (!selected || selected.id !== requestId) { S.writeQueue(this.dir, queue, this.fs, { previousJson }); return null; }
      const lease = this._tryAcquireVectorLocked(phase, request, exclusive, requestId);
      if (!lease) { S.writeQueue(this.dir, queue, this.fs, { previousJson }); return null; }
      mine.state = 'RUNNING';
      S.recordGrant({ requests: queue.requests, granted: mine, eligible });
      try { S.writeQueue(this.dir, queue, this.fs, { previousJson }); } catch (error) { lease.release(); throw error; }
      const originalRelease = lease.release;
      lease.release = () => {
        const complete = originalRelease();
        // Physical release remains the source of truth. The next lock holder
        // reconciles this RUNNING row from stamps; this avoids declaring a
        // grant released if a filesystem removal is retryable.
        return complete;
      };
      return lease;
    });
  }

  _registerFairRequest(requestId, phase, request, exclusive, { attempting = true, at = this.now() } = {}) {
    return this._withAdmissionLock(phase, request, () => {
      // An IDLE-GATED poll (attempting === false) on a row that
      // is already registered mutates nothing -- its write is skipped below. A
      // WILLING poll moves `attemptingAt` (below), so it still writes.
      const { queue, json: previousJson } = S.readQueueWithJson(this.dir, this.fs);
      let cancelled = [];
      try { cancelled = this.fs.readdirSync(this.dir).filter((name) => name.startsWith('.admission-cancel-')).map((name) => name.slice('.admission-cancel-'.length)); } catch { /* no intents */ }
      if (cancelled.length) {
        queue.requests = queue.requests.filter((item) => !cancelled.includes(item.id));
      }
      // Keep the bound meaningful: completed physical grants and dead queued
      // owners cannot consume it forever.
      const physical = new Set();
      const liveTenantIds = new Set();
      let entries = [];
      try { entries = this.fs.readdirSync(this.dir); } catch { /* empty */ }
      const reapNow = this._shouldReap(at);
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        if (reapNow) this._reapIfDead(path.join(this.dir, entry));
        const owner = this._readOwner(path.join(this.dir, entry, 'owner.json'));
        if (owner && owner !== S.UNREADABLE && owner.requestId) physical.add(owner.requestId);
        if (owner && owner !== S.UNREADABLE && owner.tenantId) liveTenantIds.add(owner.tenantId);
      }
      projectObserved.reactivateCampaignRows(queue, physical); // Same ticket-preserving flip as _fairAttempt's, before this sweep
      // Same retention rule as _fairAttempt's own sweep (see _requestAlive).
      queue.requests = queue.requests.filter((item) => (item.state === 'RUNNING' && physical.has(item.id)) || (item.state === 'REQUESTED' && this._requestAlive(item)));
      for (const item of queue.requests) liveTenantIds.add(item.tenantId);
      this._pruneDeadTenantPlans(queue, liveTenantIds, at);
      const existing = queue.requests.find((item) => item.id === requestId);
      if (existing) {
        if (attempting) {
          // Renew at most every ATTEMPT_RENEW_MS (see the constant), so
          // an unchanged poll serializes identically and writeQueue() skips it.
          const prev = existing.attemptingAt;
          if (!Number.isFinite(prev) || at < prev || at - prev >= S.ATTEMPT_RENEW_MS) existing.attemptingAt = at;
        }
        else if (existing.attemptingAt === undefined) existing.attemptingAt = null;
        S.writeQueue(this.dir, queue, this.fs, { previousJson });
        for (const id of cancelled) try { this.fs.rmSync(path.join(this.dir, `.admission-cancel-${id}`), { force: true }); } catch { /* retry later */ }
        return true;
      }
      // Bound one origin's outstanding host work before the global cap: extra
      // same-tenant phases wait locally and cannot crowd out a new worktree.
      const tenantPending = queue.requests.filter((item) => item.state === 'REQUESTED' && item.tenantId === this.tenantId).length;
      if (tenantPending >= Math.max(1, this.capacity)) {
        // Refused by the SAME-TENANT cap, not a lock miss --
        // a local wait bounded by this worktree's own rows, never host contention.
        // `false` (distinct from _withAdmissionLock's lock-miss `null`) lets
        // acquire() restart the admission clock and count this separately.
        this._lastRefusal = { at, requestId, tenantRows: tenantPending };
        S.writeQueue(this.dir, queue, this.fs, { previousJson });
        return false;
      }
      if (queue.requests.length >= 128) { const error = new Error('HostSlotBroker: admission queue is full'); error.code = 'TEST_RESOURCE_ADMISSION_QUEUE_FULL'; throw error; }
      const others = new Set(queue.requests.filter((item) => item.state === 'REQUESTED' && item.tenantId !== this.tenantId).map((item) => item.tenantId));
      queue.requests.push({ id: requestId, ticket: queue.nextTicket++, state: 'REQUESTED', tenantId: this.tenantId, runId: this.runId, pid: this.owner.pid, pidScope: this.currentPidScope, resource: request, exclusive, bypasses: 0, bypassAllowance: S.bypassAllowance(others.size), protected: this._isLandingRow, remaining: this._remainingFor(queue, this.tenantId), role: this.role, family: this.family, ...this._backgroundFields, ...projectObserved.campaignRowFields(this, at) });
      queue.requests[queue.requests.length - 1].attemptingAt = attempting ? at : null;
      S.writeQueue(this.dir, queue, this.fs, { previousJson });
      for (const id of cancelled) try { this.fs.rmSync(path.join(this.dir, `.admission-cancel-${id}`), { force: true }); } catch { /* retry later */ }
      return true;
    });
  }

  // The tenant's registered plan, read from queue.tenants
  // (registerTenantPlan's own store) -- null when unregistered/finished, so
  // an unclassified or already-drained tenant falls back to the default
  // (big) size class rather than a stale small-class priority.
  _remainingFor(queue, tenantId) {
    const entry = queue.tenants && queue.tenants[tenantId];
    // Missing or unsupported producer maps and unowned cohorts cannot prove a
    // complete known count. Preserve their bytes and use the default size class.
    const currentProducerMap = entry?.producers && typeof entry.producers === 'object' && !Array.isArray(entry.producers);
    return currentProducerMap && !entry.unowned && Number.isFinite(entry.remaining) ? entry.remaining : null;
  }

  // A background tenant's fresh queued row carries
  // `background: true` so the PURE policy (test-admission-policy.js) can yield to
  // every foreground request. A foreground owner spreads NO key at all, so both
  // row literals stay byte-identical to base when the flag is off.
  get _backgroundFields() { return this.owner.background === true ? { background: true } : {}; }

  // A landing row is stamped `protected` (both REQUESTED literals) because an older waiter's policy honours
  // `protected` and ignores `role`. Same test as the policy's isLanding.
  get _isLandingRow() { return typeof this.role === 'string' && this.role !== ''; }

  // Mirrors how ticket/protected are already stamped directly onto each
  // REQUESTED row: a foreign broker process's PURE selectRequest() ranks by
  // `remaining` without cross-referencing queue.tenants itself.
  _stampRemaining(queue, tenantId, remaining) {
    for (const item of queue.requests) {
      if (item.state === 'REQUESTED' && item.tenantId === tenantId) item.remaining = remaining;
    }
  }

  // A crashed runner leaves
  // queue.tenants[tenantId] stamped forever -- deletes any plan with no live
  // REQUESTED/RUNNING row and no live held slot (both already known to the
  // caller from the SAME dead-row scan every fair-admission transaction
  // already performs), once the plan is older than TENANT_PLAN_GRACE_MS. The
  // calling instance's OWN tenantId is always exempt: it is about to
  // register/extend its own row in this same transaction and must never
  // reap a plan it just registered.
  _pruneDeadTenantPlans(queue, liveTenantIds, now) {
    if (!queue.tenants) return;
    for (const tenantId of Object.keys(queue.tenants)) {
      if (tenantId === this.tenantId || liveTenantIds.has(tenantId)) continue;
      const entry = queue.tenants[tenantId];
      const registeredAt = Number.isFinite(entry?.registeredAt) ? entry.registeredAt : 0;
      if ((now - registeredAt) < TENANT_PLAN_GRACE_MS) continue;
      // IN ADDITION to the existing conditions, a plan may only be reaped
      // when every recorded producer scope is provably this observer's own domain. A plan
      // from a pre-scope tree (no provenance), one naming another namespace, or one whose
      // scope list is unreadable is RETAINED: an advisory row is not evidence, and deleting
      // it would silently retag live foreign work as this domain's.
      if (!this._planScopesComparable(entry)) continue;
      delete queue.tenants[tenantId];
    }
  }

  // True only when a plan's recorded provenance is non-empty and EVERY
  // entry is a scope this observer can call its own. A missing/empty array is UNKNOWN
  // provenance (legacy), and a null, non-string or foreign entry is retained.
  _planScopesComparable(entry) {
    const scopes = entry?.pidScopes;
    // A MISSING field is a plan written by a pre-scope tree: its provenance is UNKNOWN, which
    // is judged by exactly the same rule as any other missing scope -- comparable off Linux
    // (the platform string is the whole domain there) and never on Linux, where a missing
    // scope stays uncertain. Fail closed only on a malformed or empty list.
    if (scopes === undefined || scopes === null) return S.samePidScope(this.currentPidScope, undefined);
    if (!Array.isArray(scopes) || scopes.length === 0) return false;
    return scopes.every((scope) => {
      // An explicit null/undefined ENTRY is the same UNKNOWN provenance as a missing field.
      // Any other non-string, or an empty string, is malformed and fails closed; a foreign
      // string is never comparable.
      if (scope === null || scope === undefined) return S.samePidScope(this.currentPidScope, scope);
      if (typeof scope !== 'string' || scope.length === 0) return false;
      return S.samePidScope(this.currentPidScope, scope);
    });
  }

  // Recompute the advisory total under the same admission lock as its writer.
  // Legacy entries have no producer ownership: keep their uncertainty rather
  // than granting a partial known cohort small-tenant priority.
  _publishTenantPlan(queue, tenantId, entry) {
    const counts = Object.values(entry.producers);
    if (!counts.length && !entry.unowned) delete queue.tenants[tenantId];
    else {
      const total = counts.reduce((sum, count) => sum + count, 0);
      entry.remaining = !entry.unowned && Number.isSafeInteger(total) ? total : null;
      queue.tenants[tenantId] = entry;
    }
    this._stampRemaining(queue, tenantId, this._remainingFor(queue, tenantId));
  }

  // Counts logical files. Concurrent producers in one tenant contribute
  // independently; repeating registration replaces only this instance's count.
  registerTenantPlan({ tenantId, remainingFiles } = {}) {
    if (typeof tenantId !== 'string' || !tenantId) throw new Error('HostSlotBroker.registerTenantPlan: tenantId required');
    if (!Number.isSafeInteger(remainingFiles) || remainingFiles < 0) throw new Error('HostSlotBroker.registerTenantPlan: remainingFiles must be a non-negative integer');
    return this._withAdmissionLock('register-tenant-plan', this._resourceRequest({}), () => {
      const { queue, json: previousJson } = S.readQueueWithJson(this.dir, this.fs);
      queue.tenants = queue.tenants || {};
      const prior = queue.tenants[tenantId];
      const entry = prior && prior.producers && typeof prior.producers === 'object' && !Array.isArray(prior.producers)
        ? prior
        : { producers: {}, ...(prior ? { unowned: true } : {}) };
      // Keep the original grace origin; re-registration must not extend it.
      entry.registeredAt = Number.isFinite(prior?.registeredAt) ? prior.registeredAt : this.now();
      // Record the producer DOMAINS this advisory plan was written for. The
      // union is additive -- a producer in a second namespace ADDS its own scope and never
      // retags the scopes already recorded (so a mixed plan stays retained), and a plan that
      // predates this field keeps its UNKNOWN provenance as an explicit null entry rather
      // than being silently adopted by whichever domain reads it next.
      const scopes = Array.isArray(prior?.pidScopes) ? [...prior.pidScopes] : (prior ? [null] : []);
      if (this.currentPidScope !== null && !scopes.includes(this.currentPidScope)) scopes.push(this.currentPidScope);
      entry.pidScopes = scopes;
      if (remainingFiles) entry.producers[this._tenantPlanId] = remainingFiles;
      else delete entry.producers[this._tenantPlanId];
      this._publishTenantPlan(queue, tenantId, entry);
      S.writeQueue(this.dir, queue, this.fs, { previousJson });
      return true;
    });
  }

  // A completion can debit only its producer. Drained, unregistered or legacy
  // producers cannot consume a concurrent or later plan, even with the same PID.
  completeWorkUnit({ tenantId, count = 1 } = {}) {
    if (typeof tenantId !== 'string' || !tenantId) throw new Error('HostSlotBroker.completeWorkUnit: tenantId required');
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('HostSlotBroker.completeWorkUnit: count must be a positive integer');
    return this._withAdmissionLock('complete-work-unit', this._resourceRequest({}), () => {
      const { queue, json: previousJson } = S.readQueueWithJson(this.dir, this.fs);
      const entry = queue.tenants && queue.tenants[tenantId];
      if (!entry?.producers || !Object.hasOwn(entry.producers, this._tenantPlanId)) return false;
      const next = Math.max(0, entry.producers[this._tenantPlanId] - count);
      if (next === 0) delete entry.producers[this._tenantPlanId];
      else entry.producers[this._tenantPlanId] = next;
      this._publishTenantPlan(queue, tenantId, entry);
      S.writeQueue(this.dir, queue, this.fs, { previousJson });
      return true;
    });
  }

  _cancelQueuedRequest(requestId, phase, request) {
    if (!this.fairAdmission) return;
    const cancelled = this._withAdmissionLock(phase, request, () => {
      const { queue, json: previousJson } = S.readQueueWithJson(this.dir, this.fs);
      queue.requests = queue.requests.filter((item) => item.id !== requestId);
      S.writeQueue(this.dir, queue, this.fs, { previousJson });
      return true;
    });
    if (!cancelled) {
      // Durable cancellation intent is consumed by the next lock holder; it
      // prevents an abort racing an occupied admission lock from resurrecting
      // a live-pid REQUESTED record.
      try { this.fs.writeFileSync(path.join(this.dir, `.admission-cancel-${requestId}`), 'cancelled'); } catch { /* best effort; caller reports abort */ }
    }
  }

  // The public entry point validates and
  // CAPTURES the caller's options exactly once, then enqueues a private,
  // per-instance FIFO entry. Only this instance's head entry runs the global
  // admission loop, so N simultaneous acquires on one instance are ONE pending
  // global admission instead of N (a burst of REQUESTED rows and
  // admission-lock misses per waiter, with capacity and cores free).
  // Held leases stay fully concurrent: the private turn is released when the
  // entry's admission SETTLES, never when its lease is released.
  async acquire({ phase, exclusive = null, signal, resource } = {}) {
    if (exclusive !== null && !S.isValidExclusiveToken(exclusive)) throw new Error(`HostSlotBroker.acquire: invalid exclusive token ${exclusive}`);
    const request = this._resourceRequest(resource);
    // A pre-aborted call never creates an entry (nothing to clean up, no
    // shared row to cancel). Validation stays inside this async method, so bad
    // input still rejects rather than throwing synchronously.
    S.HostSlotBroker._checkAbort(signal);
    const entry = {
      phase,
      exclusive,
      signal: signal || null,
      // Normalized once, from the caller's values -- never re-derived from a
      // caller-owned object that may have been mutated before dispatch.
      request,
      requestId: projectObserved.campaignRequestId(this), // One STABLE ticket per campaign, a fresh uuid for everyone else
      // The wall clock starts at the PUBLIC call, so the private
      // FIFO wait is inside waitedMs/warnings/error details.
      requestedAt: this.now(),
      resolve: null,
      reject: null,
      abortListener: null,
      state: 'queued',
    };
    const settled = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
    // Attached before the entry becomes visible in the queue and detached at
    // dispatch: after that the global loop owns cancellation, so a queued abort
    // can never race the active path.
    entry.abortListener = () => this._abortQueuedLocalEntry(entry);
    if (entry.signal) entry.signal.addEventListener('abort', entry.abortListener, { once: true });
    this._localAcquireQueue.push(entry);
    this._drainLocalAcquireQueue();
    return settled;
  }

  // A queued (never dispatched) abort: drop the entry and its listener, reject
  // exactly once, and keep the FIFO moving. A queued entry never reached global
  // admission, so there is no shared row to cancel and no cancellation intent
  // to write.
  _abortQueuedLocalEntry(entry) {
    if (entry.state !== 'queued') return;
    const index = this._localAcquireQueue.indexOf(entry);
    if (index >= 0) this._localAcquireQueue.splice(index, 1);
    if (entry.signal) entry.signal.removeEventListener('abort', entry.abortListener);
    entry.state = 'settled';
    entry.reject(projectObserved.makeAbortError());
    this._drainLocalAcquireQueue();
  }

  // Dispatch at most ONE pending global acquire per instance. Successors
  // keep their FIFO order in the private queue. The abort is rechecked at the
  // transfer point -- after the queued listener is detached, before the loop's
  // own first check -- so an abort delivered in that window is never lost.
  _drainLocalAcquireQueue() {
    if (this._localAcquireActive) return;
    while (this._localAcquireQueue.length) {
      const entry = this._localAcquireQueue.shift();
      if (entry.state !== 'queued') continue;
      if (entry.signal) entry.signal.removeEventListener('abort', entry.abortListener);
      if (entry.signal && entry.signal.aborted) {
        entry.state = 'settled';
        entry.reject(projectObserved.makeAbortError());
        continue;
      }
      entry.state = 'active';
      this._localAcquireActive = entry;
      this._runLocalEntry(entry);
      return;
    }
  }

  // Every exit path -- grant, rejection, or a synchronous throw from an
  // injected dependency -- settles the caller, frees the private turn and
  // starts the next follower, so no failure can strand the queue, and no
  // permit is ever retained until lease release.
  _runLocalEntry(entry) {
    let settled;
    try {
      settled = this._acquireGlobal(entry);
    } catch (error) {
      settled = Promise.reject(error);
    }
    settled.then(
      (lease) => { entry.state = 'settled'; entry.resolve(lease); this._releaseLocalTurn(entry); },
      (error) => { entry.state = 'settled'; entry.reject(error); this._releaseLocalTurn(entry); },
    );
  }

  _releaseLocalTurn(entry) {
    if (this._localAcquireActive === entry) this._localAcquireActive = null;
    this._drainLocalAcquireQueue();
  }

  // The one global admission loop (resource atomicity, capacityFor, idle
  // floor, protected head, dominant share, small-tenant ordering, ancestor
  // borrow and the saturation ceiling are all unchanged). Only the two
  // clocks' start points differ from the pre-FIFO code: `acquireStartedAt` is
  // the PUBLIC call (private FIFO wait included), `started` is this entry's
  // DISPATCH to global admission -- preserving the local-cap/idle-gated reset
  // semantics and the existing 120 s host-contention budget exactly, with no
  // new or longer timeout.
  async _acquireGlobal(entry) {
    const { phase, exclusive, signal, request, requestId } = entry;
    const acquireStartedAt = entry.requestedAt; // waitedMs: wall time since the PUBLIC acquire() call, including local waits
    let started = this.now(); // The host-contention admission clock starts at DISPATCH; restarts on a same-tenant cap refusal
    // Wall-clock start of the CURRENT unbroken run of
    // idle-gated polls, null while not idle-gated. Deliberately NOT the same
    // thing as `acquireStartedAt` -- a same-tenant cap refusal is still a
    // LOCAL wait bounded only by its own worktree's rows and the file
    // timeouts (the existing invariant); the hard
    // ceiling below bounds only a genuinely continuous host-saturation wait.
    let hostSaturatedSince = null;
    let warned = false;
    let granted = false;
    let lastWarnAt = acquireStartedAt; // The cadence tracks wall time, not the admission clock (see below)
    let polls = 0;
    let lockMisses = 0;
    let tenantCapDeferrals = 0;
    let siblingDeferrals = 0; // Polls deferred to a SIBLING phase of this run (another tenant, same family) -- a LOCAL wait, like tenantCapDeferrals
    let progressWaits = 0; let progressWaitSince = null; // Polls classified as a PROGRESS wait (this run's family already holds a lease, or an interactive requester was deferred to the armed reserve) and the wall-clock start of the CURRENT unbroken run of them (null while none). Deliberately NOT `started`: a progress wait restarts `started`, so `progressWaitSince` is the wait's own bound.
    let idleGated = 0; // The run's poll counters also accumulate on this._slotWait (below)
    // Computed once per poll, reused for the periodic wait line AND
    // for error.details at timeout -- so "last attempt" never disagrees with
    // itself between the console and the coded error.
    let lastWhyInfo = { why: 'no attempt reached selection yet', tenantRows: null, usedCpu: null, rows: null, stalePids: null, landingWaiting: null };
    // Test observability only; not part of the public API (not exported, not a
    // documented surface) -- lets a unit test read the live poll counters of
    // an in-flight acquire() that is aborted rather than timed out,
    // since error.details only exists at the moment of a TIMEOUT throw.
    this._lastAcquireStats = siblingFamily.acquireStats(requestId, polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, progressWaits);
    try {
    for (;;) {
      polls += 1;
      // Decide willingness BEFORE registering so the queue row records whether
      // this owner will actually attempt a claim this poll (see ATTEMPT_FRESH_MS).
      // Below the floor no idle sample is taken (sample accounting is
      // unchanged); the legacy-row heuristic then treats holders' heads as
      // not attempting, which can only skip a legacy head that would have
      // been retried by its own owner anyway.
      const idleSatisfied = this.held() < this.floor ? false : await this._idleGateSatisfied();
      // A VERIFIER row is never idle-gated -- it registers as `attempting: true` even
      // while `_idleGateSatisfied()` is false, so it holds the head of the line and no other
      // waiter's own `selectRequest` can read it as stale (a verifier that is not attempting is
      // skippable, and being skipped is exactly the incident above). What this may CONSUME is
      // UNCHANGED and still bounded: `fits`/`eligible` in _fairAttempt require
      // cpuSlots <= capacity - usedCpu AND memoryBytes <= budget - usedMemory, so a verifier's
      // footprint is its own resource vector and nothing more; a verifier that cannot fit simply
      // waits (and meets the same admission ceilings) exactly as before. Only its WILLINGNESS
      // changes, never the host's budget. `brokerPriorityEnabled()` false restores today's
      // idle-gated poll for every role.
      const willing = ((this.role === 'verifier' && brokerPriorityEnabled()) || projectObserved.interactiveSelfWilling(this)) // An interactive broker whose own row is inside the reserve is willing without a fresh idle sample.
        ? true
        : this.held() < this.floor || idleSatisfied;
      const tick = this.now(); // one timestamp per poll: registration stamp and staleness read agree
      const registered = !this.fairAdmission || this._registerFairRequest(requestId, phase, request, exclusive, { attempting: willing, at: tick });
      try { S.HostSlotBroker._checkAbort(signal); if (this.owner.background === true) { const intent = readBackgroundYield(this.dir, this.tenantId, { fsImpl: this.fs, now: tick, consume: true }); if (intent) { this._yieldRefusals += 1; throw backgroundYieldError({ tenantId: this.tenantId, phase, requestId, ageMs: intent.ageMs, capMs: intent.capMs }); } } } catch (error) { this._cancelQueuedRequest(requestId, phase, request); throw error; } // THIS is the holder's side of the cooperative refusal -- EVERY poll of a `background` holder's own admission loop is its check-in, so a standing yield intent is consumed HERE and the holder releases (cancels its own queued row and throws the coded TEST_RESOURCE_ADMISSION_YIELDED, exit 3; the nightly receipt already reads exit 3 as INCONCLUSIVE, never FAIL). No signal is sent and no other process's state is touched. A holder that never polls (an already-granted render) never reaches this line -- it keeps its lease to the DEFAULT_MAX_LEASE_AGE_MS ceiling, which is why the cap is a cooperative bound, not a hard one.
      // A same-tenant cap refusal (registered === false) is a LOCAL wait --
      // it restarts the admission clock and is never a lock miss. A lock miss
      // (registered === null, unchanged _withAdmissionLock behaviour) and a
      // deferral to another tenant's head both still consume the budget.
      // A SIBLING-family deferral restarts the clock too (below).
      if (registered === false) { tenantCapDeferrals += 1; started = this.now(); hostSaturatedSince = null; progressWaitSince = null; }
      else if (registered === null) { lockMisses += 1; hostSaturatedSince = null; progressWaitSince = null; }
      // An idle-gated poll is the same kind of local
      // wait as a same-tenant cap refusal above -- the requester isn't stuck
      // on the broker, the HOST has no idle CPU to give it. It restarts the
      // admission clock exactly like `registered === false` does, and marks
      // (or continues) an unbroken run of host saturation below.
      else if (!willing) {
        idleGated += 1; this._slotWait.idleGatedPolls += 1; started = this.now(); progressWaitSince = null;
        if (hostSaturatedSince === null) hostSaturatedSince = this.now();
      } else {
        // Registered and willing: this poll is neither a local queue wait nor
        // host-saturated -- any run of continuous saturation just ended.
        hostSaturatedSince = null;
      }
      this._lastAcquireStats = siblingFamily.acquireStats(requestId, polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, progressWaits);
      if (registered && willing) {
        const lease = this.fairAdmission ? this._fairAttempt(requestId, phase, request, exclusive, { idleSatisfied, now: tick }) : this._tryAcquireVector(phase, request, exclusive); // `tick` is this poll's own timestamp, so the grant log costs the injected clock no extra read.
        if (lease) { granted = true; this._slotWaitRecord(tick - acquireStartedAt); return this._loggedLease(lease, tick - acquireStartedAt); }
        this._slotWait.fullPolls += 1; // registered and willing, but no slot fit: every slot was held by someone else
        // Classify this no-lease poll (parts/03-progress-wait.js). A sibling-family deferral is counted first and is never a progress wait.
        const pwSel = this._lastSelection && this._lastSelection.requestId === requestId ? this._lastSelection : null; const pwSibling = !!(pwSel && pwSel.siblingDeferral === true); // the existing test VERBATIM: unchanged, so a poll already counted is never reclassified
        const pwProgress = projectObserved.isProgressWait({ selection: pwSel, familyHoldsLease: projectObserved.familyHoldsLease(this), requesterInteractive: projectObserved.isInteractive({ role: this.role, background: this.owner.background }), env: process.env });
        if (pwSibling) { siblingDeferrals += 1; progressWaitSince = null; } else if (pwProgress) { progressWaits += 1; if (progressWaitSince === null) progressWaitSince = this.now(); } else progressWaitSince = null;
        if (pwSibling || pwProgress) { started = this.now(); hostSaturatedSince = null; } // A LOCAL wait restarts the 120 s clock and clears the saturation run
        this._lastAcquireStats = siblingFamily.acquireStats(requestId, polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, progressWaits);
      }
      // Expiry runs AFTER this poll's grant attempt, so a slot freed during the last sleep is granted, never refused while free. A hard wall-clock ceiling on an UNBROKEN run of host saturation (keyed off `hostSaturatedSince`, not `acquireStartedAt`), so a same-tenant cap refusal stays unbounded by it, exactly as before.
      if (hostSaturatedSince !== null && !this.campaign && this.now() - hostSaturatedSince >= this.admissionHardCeilingMs) {
        this._cancelQueuedRequest(requestId, phase, request);
        throw projectObserved.stampCeilings(siblingFamily.admissionTimeoutError({ message: `HostSlotBroker: host stayed saturated for ${this.admissionHardCeilingMs}ms (idle-gated polls ${idleGated}); admission abandoned`,
          now: this.now(), acquireStartedAt, started, polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, capacity: this.capacity, lastWhyInfo, reason: 'host-saturated-ceiling' }), this);
      }
      if (projectObserved.admissionExpired(this, started)) { // A CAMPAIGN ticket is bounded by its DEADLINE, not the 120 s per-request budget; probes, gates and plain runs keep the budget (../parts/01-project-observed.js#admissionExpired)
        this._cancelQueuedRequest(requestId, phase, request);
        throw projectObserved.stampCeilings(siblingFamily.admissionTimeoutError({ message: projectObserved.admissionExpiredMessage(this, exclusive),
          now: this.now(), acquireStartedAt, started, polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, capacity: this.capacity, lastWhyInfo, reason: projectObserved.admissionExpiredReason(this) }), this);
      }
      // The progress wait's OWN hard ceiling -- it restarts `started`, so this bounds it alone (the 120 s budget cannot).
      if (progressWaitSince !== null && !this.campaign && this.now() - progressWaitSince >= this.admissionHardCeilingMs) {
        this._cancelQueuedRequest(requestId, phase, request);
        throw projectObserved.stampCeilings(siblingFamily.admissionTimeoutError({ message: `HostSlotBroker: progress wait lasted ${this.admissionHardCeilingMs}ms (progress waits ${progressWaits}); admission abandoned`,
          now: this.now(), acquireStartedAt, started, polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, capacity: this.capacity, lastWhyInfo, reason: 'progress-wait-ceiling' }), this);
      }
      // Recompute the "why" once per poll from this poll's own outcome
      // (a fresh same-tenant cap refusal) or the freshest selection/refusal
      // recorded for this requestId, so a long wait's console line and the
      // eventual error.details always agree.
      if (registered === false) {
        const refusal = this._lastRefusal && this._lastRefusal.requestId === requestId ? this._lastRefusal : null;
        const tenantRows = refusal ? refusal.tenantRows : null;
        lastWhyInfo = { why: `waiting behind ${tenantRows} queued rows of this worktree (cap ${this.capacity})`, tenantRows, usedCpu: null, rows: null, stalePids: null, landingWaiting: null };
      } else {
        const sel = this._lastSelection && this._lastSelection.requestId === requestId ? this._lastSelection : null;
        if (sel && sel.refusedByTenantCap) {
          lastWhyInfo = { why: `waiting behind ${sel.tenantRows} queued rows of this worktree (cap ${this.capacity})`, tenantRows: sel.tenantRows, usedCpu: sel.usedCpu, rows: sel.rows, stalePids: sel.stalePids, landingWaiting: null };
        } else if (sel) {
          lastWhyInfo = {
            why: `last attempt: ${sel.mine ? 'selected but no slot fit' : sel.selected ? `deferred to ${sel.selected.tenantId}/pid ${sel.selected.pid}${sel.selected.protected ? ' (protected)' : ''}${sel.selected.fits ? '' : ' (does not fit)'} selected for ${Math.round(sel.selected.selectedFor / 1000)}s` : 'no head fits'}; usedCpu ${sel.usedCpu}, rows ${sel.rows}, stale pids ${sel.stalePids}`,
            tenantRows: null, usedCpu: sel.usedCpu, rows: sel.rows, stalePids: sel.stalePids, landingWaiting: sel.landingWaiting,
          };
        } else {
          lastWhyInfo = { why: 'no attempt reached selection yet', tenantRows: null, usedCpu: null, rows: null, stalePids: null, landingWaiting: null };
        }
      }
      // The cadence and the printed "waited"
      // figure must track wall time since THIS acquire() call
      // (acquireStartedAt), not the admission clock (`started`) --
      // restarts `started` on every same-tenant cap refusal, so a requester
      // stuck behind its own worktree's rows would otherwise never satisfy
      // "> WAIT_WARN_MS" (started stays ~= now) and, worse, would print
      // "waited 0s" the one time the 30 s repeat timer did fire. `started`
      // is kept for the admission-clock figure appended alongside it.
      if ((!warned && this.now() - acquireStartedAt > WAIT_WARN_MS) || this.now() - lastWarnAt > WAIT_REPEAT_MS) {
        warned = true; lastWarnAt = this.now();
        // An operator watching the wait line needs to
        // know whether the admission clock is currently paused (this poll was
        // idle-gated -- the host has no CPU, not a broker/tenant contention
        // issue) or running (a real contention wait against admissionTimeoutMs).
        const clockState = !willing ? `clock paused: host saturated (idle-gated ${idleGated} polls)` : 'clock running';
        // Name the dead holders so a stuck waiter can see the
        // leak and the supported way out of it. Cheap by construction -- see
        // _listHoldersDetailed().
        const holderInfo = this._listHoldersDetailed();
        const deadHint = holderInfo.dead ? `; dead holders: ${holderInfo.dead} — run: node tools/test-slot-broker.js reap` : '';
        // A dead holder may be an orphan-past-deadline lease whose
        // detached groups are STILL ALIVE, so the broker must reclaim it by itself rather
        // than wait for an operator. Awaited: this loop is already async, the wait is
        // bounded by ORPHAN_CANCEL_GRACE_MS, and the next poll then sees the freed slot.
        // Single-flight (parts/01) keeps a second concurrent waiter from signalling again.
        if (holderInfo.dead) await this._reapOrphansOnWaitPath();
        // The waiter names its own role, and while landing rows are queued it says so --
        // a session that is being held for the landing queue should read that, not "no head fits".
        const landingNote = (Number(lastWhyInfo.landingWaiting) > 0 ? `; landing queue: ${lastWhyInfo.landingWaiting} row(s) waiting — sessions held for landing` : '') + projectObserved.campaignWaitNote(this); // A campaign names itself, its position, aged yes/no and its deadline here
        process.stderr.write(siblingFamily.waitLine({ role: this.role, cpuCeiling: projectObserved.cpuCeilingFor(this), portCeiling: this.capacity, interactiveReserve: projectObserved.interactiveReserveSlots(projectObserved.cpuCeilingFor(this)), usedCpu: lastWhyInfo.usedCpu, memoryBudgetBytes: this.memoryBudgetBytes, holders: holderInfo.holders, waitedS: Math.round((this.now() - acquireStartedAt) / 1000), admissionClockS: Math.round((this.now() - started) / 1000), lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, progressWaits, why: lastWhyInfo.why, clockState, landingNote, deadHint }));
      }
      // Jittered poll: identical 250 ms cadences from ~30 loops line up on the lock.
      try { await this._sleep(Math.round(this.pollMs * (0.75 + Math.random() * 0.5)), signal); } catch (error) { this._cancelQueuedRequest(requestId, phase, request); throw error; }
    }
    } finally {
      if (!granted) this._cancelQueuedRequest(requestId, phase, request);
    }
  }

  // Fold ONE completed acquisition into the run's in-memory aggregate (no I/O). The two
  // poll counters are accumulated in the acquire loop itself (this._slotWait.fullPolls / idleGatedPolls).
  _slotWaitRecord(waitMs) {
    const s = this._slotWait; s.acquisitions += 1; s.totalWaitMs += waitMs;
    if (waitMs > s.maxWaitMs) s.maxWaitMs = waitMs;
  }
  // The run's aggregate: total wait, acquisitions, largest single wait, full-slot polls, idle-gated
  // polls, and the role the run's rows actually carried (null == an ordinary session row).
  slotWaitAggregate() { return { ...this._slotWait, role: this.role, yieldRefusals: this._yieldRefusals }; } // How many acquisitions THIS run had refused by the background-residency cap, so the metric row can tell "the wait got shorter" from "the yield fired".
  _tryClaimOne(phase) {
    return this._tryAcquireVector(phase, this._resourceRequest());
  }

  async acquireUpTo(max, { phase, signal, resource } = {}) {
    // A port-less `resource` (`{ ports: false }`) raises the
    // growth ceiling to capacityFor() instead of the port-bearing
    // this.capacity -- see with-test-slots.js / lint-parallel.js callers.
    const startedAt = this.now(); // The growth slots' own waitMs
    const cap = Math.max(1, Math.min(Number(max) || 1, this.capacityFor(this._resourceRequest(resource))));
    const slots = [await this.acquire({ phase, signal, resource })];
    while (slots.length < cap) {
      if (signal?.aborted) break;
      if (this.held() >= this.floor && !(await this._idleGateSatisfied())) break;
      // Growth is another host admission request.  It must not take the old
      // direct physical-claim fast path and jump a queued tenant.
      const growthId = crypto.randomUUID();
      const growthRequest = this._resourceRequest(resource);
      const registered = !this.fairAdmission || this._registerFairRequest(growthId, phase, growthRequest, null);
      const extra = this.fairAdmission
        ? (registered ? this._fairAttempt(growthId, phase, growthRequest, null) : null)
        : this._tryClaimOne(phase);
      if (!extra) {
        if (this.fairAdmission) this._cancelQueuedRequest(growthId, phase, this._resourceRequest(resource));
        break;
      }
      // An opportunistic growth slot is a grant too (the first slot was logged by
      // acquire() itself, which is where the wait clock lives).
      slots.push(this._loggedLease(extra, this.now() - startedAt));
    }
    const release = () => {
      let complete = true;
      for (const slot of slots) if (!slot.release()) complete = false;
      return complete;
    };
    return { granted: slots.length, slots, release };
  }

  // The read-only view moved verbatim to parts/01-project-observed.js, where
  // each row reports its recorded pidScope and `alive` is null for an uncomparable row.
  static inspect(dir, options) { return projectObserved.inspect(dir, options); }

  static foreignTestProcesses(opts) {
    return S.foreignTestProcessesImpl(opts);
  }

  // One observation of the legacy `.admission` claim --
  // is a LIVE older holder (an owner.json with no `admissionProtocol` stamp)
  // sitting in it right now? `status` is a fresh CLI process and cannot see a
  // long-lived broker instance's lifetime counter, so it reports this
  // observation under the same field name; a running instance's count is
  // passed through by a caller that has one. Zero means "no legacy holder was
  // seen", which is the reading the 7-consecutive-day rule needs.
  static _legacyAdmissionObservation(dir, { pidScope: observeScope = S.pidScope } = {}) {
    let data = null;
    try {
      // A physical wire read -- decoded before any pid/protocol observation, so
      // an envelope this tree cannot classify is never mistaken for a legacy holder.
      data = S.decodeBrokerRecord(JSON.parse(fs.readFileSync(path.join(dir, '.admission', 'owner.json'), 'utf8')), 'owner');
    } catch {
      // expected: an absent, unreadable or torn stamp is not a legacy holder
      return 0;
    }
    if (!data || !projectObserved.isValidPid(data.pid)) return 0;
    if (data.admissionProtocol !== undefined) return 0;
    // This is a PID probe on another process's stamp, so it is only taken for a
    // comparable domain (a legacy row stays comparable off Linux, so that count is
    // unchanged there). A foreign/unknown-scope holder is not counted and not probed.
    if (!S.samePidScope(projectObserved.observePidScope(observeScope), data.pidScope)) return 0;
    return projectObserved.isAliveWith(process.kill, data.pid) ? 1 : 0;
  }

  static status(dir, { capacity, memoryBudgetBytes, legacyAdmissionSightings, pidScope: observeScope } = {}) {
    let queue = null; let queueError = null;
    try { queue = S.readQueue(dir); } catch (error) { queueError = { code: error.code || 'UNKNOWN', message: error.message }; }
    // The holders view is scope-aware (each row reports its pidScope, and
    // `alive` is null when the observer cannot compare domains); the CLI passes nothing, so
    // its default behaviour is the real observer.
    const holders = S.HostSlotBroker.inspect(dir, { pidScope: observeScope });
    let tokenHolders = [];
    try {
      tokenHolders = fs.readdirSync(path.join(dir, 'tokens')).filter(S.isValidExclusiveToken).map((name) => {
        try {
          // Unmarshal the wire envelope; an unsupported/malformed envelope is an
          // UNKNOWN owner state, never a HELD token with an unreadable record.
          const owner = S.decodeBrokerRecord(JSON.parse(fs.readFileSync(path.join(dir, 'tokens', name, 'owner.json'), 'utf8')), 'owner');
          return owner ? { name, owner, state: 'HELD' } : { name, owner: null, state: 'OWNER_STATE_UNKNOWN' };
        }
        catch { return { name, owner: null, state: 'OWNER_STATE_UNKNOWN' }; }
      });
    } catch { tokenHolders = []; }
    const known = holders.filter(holder => holder.resource && Number.isSafeInteger(holder.resource.memoryBytes) && holder.resource.memoryBytes >= 0);
    const memoryUnknown = known.length !== holders.length;
    const reserved = { cpuSlots: holders.length, memoryBytes: memoryUnknown ? null : known.reduce((sum, holder) => sum + holder.resource.memoryBytes, 0) };
    const limits = { cpuSlots: Number.isSafeInteger(capacity) ? capacity : null, memoryBytes: Number.isSafeInteger(memoryBudgetBytes) ? memoryBudgetBytes : null };
    const available = { cpuSlots: limits.cpuSlots === null ? null : Math.max(0, limits.cpuSlots - reserved.cpuSlots), memoryBytes: limits.memoryBytes === null || memoryUnknown ? null : Math.max(0, limits.memoryBytes - reserved.memoryBytes) };
    const legacy = holders.some(holder => !holder.tenantId);
    // A REQUESTED row carrying a role is landing work, and while one waits every session
    // row is held behind it -- `landingQueued` names that count and a session row's own reason says
    // so, instead of the generic FAIR_TURN it would otherwise read as.
    const landingQueued = (queue?.requests || []).filter(item => item.state === 'REQUESTED' && item.role !== null && item.role !== undefined).length;
    const reasons = queueError ? ['QUEUE_CORRUPT'] : (legacy ? ['LEGACY_HOLDER'] : []);
    if (tokenHolders.some(holder => holder.state === 'OWNER_STATE_UNKNOWN')) reasons.push('OWNER_STATE_UNKNOWN');
    if (landingQueued > 0) reasons.push('LANDING_QUEUE');
    const requests = queue?.requests.map(item => {
      let reason = null;
      const isLandingRow = item.role !== null && item.role !== undefined;
      if (item.state === 'REQUESTED' && item.kind === projectObserved.CAMPAIGN_KIND) reason = item.protected ? 'RECEIPT_CAMPAIGN_AGED' : 'RECEIPT_CAMPAIGN'; else if (item.state === 'REQUESTED' && landingQueued > 0 && !isLandingRow) reason = 'LANDING_PRIORITY'; // A campaign row names itself in `status` (aged = it holds the protected turn)
      else if (item.protected) reason = 'PROTECTED_REQUEST';
      else if (item.exclusive && tokenHolders.some(holder => holder.name === item.exclusive)) reason = 'TOKEN_BUSY';
      else if (limits.cpuSlots !== null && item.resource?.cpuSlots > available.cpuSlots) reason = 'CPU_CAPACITY';
      else if (limits.memoryBytes !== null && available.memoryBytes !== null && item.resource?.memoryBytes > available.memoryBytes) reason = 'RAM_CAPACITY';
      else reason = 'FAIR_TURN';
      return { ...item, reason };
    }) || [];
    return { protocolVersion: 2, fairness: queueError ? 'degraded-queue-corrupt' : (legacy ? 'degraded-legacy-holder' : 'cooperative'), legacyAdmissionSightings: Number.isSafeInteger(legacyAdmissionSightings) && legacyAdmissionSightings >= 0 ? legacyAdmissionSightings : S.HostSlotBroker._legacyAdmissionObservation(dir, { pidScope: observeScope }), limits, reserved, available, landingQueued, cpuCeiling: projectObserved.cpuCeilingFor(null), portCeiling: limits.cpuSlots, interactiveReserve: projectObserved.interactiveReserveSlots(projectObserved.cpuCeilingFor(null)), usedCpu: reserved.cpuSlots, queue: queue ? { nextTicket: queue.nextTicket, requests } : null, queueError, holders, tokenHolders, reasons };
  }

  // The classifier instance both read-only statics below
  // share. `capacity`/`memoryBudgetBytes` are accepted only so a missing value
  // cannot throw (the constructor requires both); neither affects
  // classification. Every other input is injectable exactly as on the
  // constructor, so a caller can classify without the real process table.
  // The PID-scope reader is threaded through like kill/startOf, so a caller
  // can classify against an injected domain (unit tier) or the real observer (CLI). A null
  // scope classifies as UNKNOWN rather than throwing -- this constructor never refuses.
  static _classifierFor(dir, { capacity, memoryBudgetBytes, kill, fs: fsImpl, startOf, now, pidScope: observeScope } = {}) {
    return new S.HostSlotBroker({
      dir,
      capacity: Number.isSafeInteger(capacity) && capacity >= 1 ? capacity : 1,
      memoryBudgetBytes: Number.isSafeInteger(memoryBudgetBytes) && memoryBudgetBytes >= 1 ? memoryBudgetBytes : 1,
      kill,
      fs: fsImpl,
      startOf,
      now,
      pidScope: observeScope,
    });
  }

  // The SAME numbered-slot set as static inspect(): /^\d+$/ entries only --
  // never tokens/ or a .claim-*/.dead-* staging dir. One _reapability() call
  // per dir; the verdict is the only thing that decides.
  _reapable() {
    let entries = [];
    try { entries = this.fs.readdirSync(this.dir); } catch { /* expected: an absent broker dir has nothing to classify */ return []; }
    // Numerically ordered, so `reapable`/`reap` report a stable slot sequence
    // whatever order the directory enumerates in.
    const numbered = entries.filter((entry) => /^\d+$/.test(entry)).sort((a, b) => Number(a) - Number(b));
    const records = [];
    for (const entry of numbered) {
      const dirPath = path.join(this.dir, entry);
      let stat;
      try { stat = this.fs.statSync(dirPath); } catch { /* expected: the entry vanished between readdir and stat */ continue; }
      if (!stat.isDirectory()) continue;
      const verdict = this._reapability(dirPath);
      records.push({
        slot: Number(entry),
        pid: verdict.data ? verdict.data.pid : null,
        since: (verdict.data && verdict.data.since) || null,
        reapability: verdict.state,
        reason: verdict.reason,
      });
    }
    return records;
  }

  // Read-only: classify each numbered slot by whether it can be reclaimed.
  static reapable(dir, { capacity, memoryBudgetBytes, kill, fs: fsImpl, startOf, now, pidScope } = {}) {
    return S.HostSlotBroker._classifierFor(dir, { capacity, memoryBudgetBytes, kill, fs: fsImpl, startOf, now, pidScope })._reapable();
  }

  // Reclaim every REAPABLE slot through the normal reap path -- _verifiedRemove
  // re-reads the stamp immediately before removing, so a dir that changed since
  // the verdict is never removed out from under its (new) owner. Idempotent: a
  // second run finds nothing REAPABLE. Never touches tokens/ or .admission
  // (neither is a numbered slot).
  static reap(dir, { capacity, memoryBudgetBytes, kill, fs: fsImpl, startOf, now, pidScope } = {}) {
    // The loop moved to parts/01-project-observed.js (reap) because an
    // orphan-past-deadline holder needs the async SIGTERM->grace->SIGKILL step. It is
    // async; the caller (the CLI) awaits it. Every other holder keeps today's result.
    return projectObserved.reap.call(S.HostSlotBroker._classifierFor(dir, { capacity, memoryBudgetBytes, kill, fs: fsImpl, startOf, now, pidScope }), dir);
  }
};

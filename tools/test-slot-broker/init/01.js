'use strict';
const S = require('../state');
const ATTEMPT_FRESH_MS = 3000;



// The host-wide capacity broker.
// A directory under os.tmpdir(), not a daemon. Reuses the
// tools/test-host-sample.js for idle-core sampling and the foreign-process
// census; does not duplicate that logic.
//
// Slot n owns ports [PORT_BASE + 64n, PORT_BASE + 64n + 63] (PORT_BASE = 30000). Exclusive tokens
// ('browser' | 'platform-service' | 'package-network' | 'host-load') live beside
// the numbered slots as tokens/<name>/, claimed/reaped the same way.
//
// A slot/token is claimed by writing
// owner.json into a private mkdtemp'd staging dir and renameSync'ing it into
// place -- rename onto an existing (non-empty) directory fails atomically, so
// a claim is either fully-formed-and-visible or it never existed; there is no
// window where a bare, unstamped directory is visible to a concurrent
// claimant. Every removal (reap OR release) re-reads owner.json immediately
// before rmSync and requires it to still match the exact record the removal
// decision was based on -- a dir is never removed out from under its current
// (or a newer) owner.





{ const __split_t = require('../../test-host-sample'); S.sampleIdleCoresImpl = __split_t.sampleIdleCores; S.foreignTestProcessesImpl = __split_t.foreignTestProcesses; }
{ const __split_t = require('../../test-admission-queue'); S.readQueue = __split_t.readQueue; S.readQueueWithJson = __split_t.readQueueWithJson; S.writeQueue = __split_t.writeQueue; S.isValidExclusiveToken = __split_t.isValidExclusiveToken; }
{ const __split_t = require('../../test-admission-policy'); S.bypassAllowance = __split_t.bypassAllowance; S.selectRequest = __split_t.selectRequest; S.recordGrant = __split_t.recordGrant; }
{ const __split_t = require('../../test-process-registry'); S.descendantState = __split_t.descendantState; S.registryOwnerState = __split_t.registryOwnerState; }
// The dead-owner reap path hands `descendantState` the
// same start-time reader the registry walk uses, so a recorded child's `birth`
// can be compared against the live process at its pid. This module is already
// required by tools/test-process-registry.js, so there is no new require-graph
// entry and no cycle.
// The PID-domain primitives come from the SAME already-required context
// module -- no new dependency, no loader or state edit.
// The disk ENVELOPE codec comes from this same already-required context
// module -- one import, no new dependency and no loader/state edit.
{ const __split_t = require('../../test-broker-context'); S.processStart = __split_t.processStart; S.pidScope = __split_t.pidScope; S.samePidScope = __split_t.samePidScope; S.encodeBrokerRecord = __split_t.encodeBrokerRecord; S.decodeBrokerRecord = __split_t.decodeBrokerRecord; }
// The reviewed logical guard brands its own failures in a private WeakSet, and a branded error
// can carry ANY code (branding never writes onto it), so the code-prefix test alone can never
// classify one. A STATIC import is correct: importing the guard module loads no SQLite (only its
// native backend is lazy) and the guard never imports this file, so there is no cycle.
{ const __split_t = require('../../test-logical-slot-mutation'); S.isLogicalAdmissionError = __split_t.isLogicalAdmissionError; }

 // below every OS ephemeral range (Linux 32768+, macOS/Windows 49152+)


// 15 slots x 64 end at 30959 <= PORT_RANGE_END (a 16th would end at 31023): 15 is the max COUNT.


// Fair-queue liveness:
// a queued row is a
// candidate head only while its owner is actually attempting claims. A holder
// at or above its floor on a host with no idle core registers every poll but
// never attempts (the idle gate), and once its head turned `protected` every
// other tenant waited on a claim that could never come -- saturated slots
// held while rows sat REQUESTED and admission timed out under load.

// A polling owner re-stamps attemptingAt at
// most this often -- at half the freshness window, a live poller is renewed
// while a stopped one is still judged stale within ATTEMPT_FRESH_MS. Stamping
// on EVERY poll serialized a new queue, so writeQueue()'s no-op guard never
// fired: a flood of .admission-queue.json FSEvents on a loaded host.
S.ATTEMPT_RENEW_MS = ATTEMPT_FRESH_MS / 2;
// registerTenantPlan() and a tenant's
// first acquire() are two separate admission-lock transactions -- a foreign
// broker's poll landing in that (normally sub-second) gap must never treat
// a just-registered, not-yet-queued plan as dead. A plan is only eligible for
// the stale-tenant reap once it is older than this.

 // a long wait re-explains itself every 30 s
            // .admission lock: 1 try + 5 jittered retries (<= ~50 ms)


// Reaping (a kill(pid, 0) probe per slot dir) ran under the lock on EVERY poll of
// EVERY loop -- twice per poll (register + attempt). Once per second per process
// is plenty for liveness and cuts lock hold time by an order of magnitude.

// macOS
// open(2) takes O_EXLOCK as a flag, so a kernel-flock admission lock needs no
// native addon. Node does not export it (fs.constants.O_EXLOCK is undefined on
// v25.2.1); the raw value is MacOSX.sdk/usr/include/sys/fcntl.h:120. Linux has
// no equivalent flag, so the kernel path is darwin-only and every other
// platform keeps today's mkdir-only admission (the same name reuse still applies
// there). `.admission.lock` is never written, never unlinked, and opened
// nowhere else; the OS releases it at close or at process death, so it needs
// no staleness, reaping or tombstone logic of its own.


S.KERNEL_ADMISSION = process.platform === 'darwin';
S.sleepSyncCell = new Int32Array(new SharedArrayBuffer(4));

// The "I could not read
// this stamp" sentinel _readOwner returns for every failure but ENOENT. Frozen
// and exported so a caller/test can identify it by reference; deliberately NOT
// a plain null, which means the opposite (nobody holds this slot).
S.UNREADABLE = Object.freeze({ unreadable: true });

S.portCapacityWarned = false;

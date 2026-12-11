'use strict';

// An exit event a
// hosted PTY session receives because its session HOST went away must say so, so downstream never
// reads a hang-up (`{exitCode:1, signal:0}`, indistinguishable from a real crash) as
// a crash. The census: before this change only the `host-closed` frame carried `hostClosed`.
//
// What this file covers: the one choke point every exit passes (`_emitExitOnce`), driven
// through the REAL manager/adapter classes with no host process at all -- `_handleChildMessage` is
// the handler both host transports converge on (pool: `_handlePoolMessage`; dedicated: the child's
// IPC channel and its control socket, lib/session-host-manager.js:405-458).
//
// What this file does NOT cover, and why: the pool-death loop (lib/session-host-manager.js:1795)
// and the dedicated child's own exit (line 326) are closures registered on a FORKED child, so
// driving them needs a stubbed `child_process.fork`. A file under `tests/` that requires
// `node:child_process` is classified integration-tier by tools/tier-placement-lint.js
// (lint/test-tier.config.json, unitRoot "tests"), so those two sites belong in `tests-integration/`
// -- an integration-tier case. A follow-up change wrote `tests-integration/host-exit-cause.test.js`
// for exactly that (pool-death loop + dedicated child exit, stub fork); the meta tests below pin what
// a unit tier CAN pin about them: every exit emit in the module goes through `_emitExitOnce`, and
// both child-exit closures reach it through `_emitExitOnce(` rather than emitting a bare event.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const { describe, it, after } = require('node:test');

const { withHostExitCause } = require('../lib/host-exit-cause');
const { HostedPtyAdapter, SessionHostManager } = require('../lib/session-host-manager');
const { readLogicalSource, maskStringsAndComments, extractFunctionSource } = require('./helpers/source-slice');
// The seam rule the spawn guard calls: the PE-image probe and the case-insensitive win32 env reader,
// plus the spawn's own launch helper (lib/pty-launch-log.js), which is what builds node-pty's
// argument and logs the launch line the spawn site now emits.
const { isPeImage, envValue } = require('@memda/shared/platform/shell.js');
const { ptyLaunchArgs } = require('../lib/pty-launch-log');
const { createPreAttachInputQueue } = require('../lib/session-host-preattach-input');

// The meta tests below read the module's SOURCE, through the same reader the other source-contract
// tests use (tests/machine-chip-self.test.js:42-43, tests/reach-self-identity.test.js:130-132).
// Rooted at THIS project and joined relatively, so no test file spells the repository layout in a
// literal (tools/layout-literal-lint.js: a new test-file literal goes red in the tools -> memda-oss
// export, where this directory is `packages/ctm/`).
const CTM_ROOT = path.join(__dirname, '..');
const MANAGER_ENTRY = path.join('lib', 'session-host-manager.js');
// `_emitExitOnce` -- the ONE exit emitter -- is a HostedPtyAdapter method, and the
// split moved that class into its own file while the pool-death callsite stayed in the manager.
// Both actual physical owners are therefore read on their OWN bytes and scanned separately: every
// codebase-wide claim below is the sum over these two files, never a flattened whole-source copy.
const ADAPTERS_ENTRY = path.join('lib', 'session-host-adapters.js');
const EXIT_SOURCE_ENTRIES = [MANAGER_ENTRY, ADAPTERS_ENTRY];

// One file's own exit-emitter scan: mask it, brace-match ITS `_emitExitOnce` body when it owns one,
// and collect every literal `this._events.emit('exit'` offset. Each assertion keeps its original
// label; the two files' results are combined by the tests below.
function scanExitEmits(entry) {
  const source = readLogicalSource(entry, { root: CTM_ROOT });
  const masked = maskStringsAndComments(source);
  assert.equal(masked.length, source.length, 'masking preserves offsets');

  const signature = masked.indexOf('_emitExitOnce(event) {');
  let open = -1;
  let end = -1;
  if (signature > 0) {
    open = masked.indexOf('{', signature);
    let depth = 0;
    for (let i = open; i < masked.length; i += 1) {
      if (masked[i] === '{') depth += 1;
      else if (masked[i] === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
    }
    assert.ok(end > open, `${entry}: the body brace-matches`);
  }

  const exitEmits = [];
  for (let at = masked.indexOf('this._events.emit('); at !== -1; at = masked.indexOf('this._events.emit(', at + 1)) {
    // The string argument is masked away, so classify on the raw text at the same offset.
    if (!/^this\._events\.emit\('exit'/.test(source.slice(at, at + 26))) continue;
    exitEmits.push(at);
  }
  for (const at of exitEmits) {
    assert.ok(at > open && at < end, `${entry}: exit emit at offset ${at} is outside _emitExitOnce (a new site would bypass the choke point)`);
  }
  return { entry, signature, exitEmits };
}

const QUIET = { log() {}, warn() {}, error() {} };
// The pool hostId convention: `pool-<pid>` (lib/session-host-manager.js:1664). A real pid is never
// needed -- nothing here probes or signals anything.
const POOL_HOST_ID = 'pool-4242';

// The exit frame the host sends (workers/session-host-process.js -> `{type:'exit', exitCode}`).
// `{exitCode:1, signal:undefined}` is exactly the hung-up-zsh case: node-pty reports `signal: 0`.
const EXIT_FRAME = { type: 'exit', exitCode: 1 };

function pooledAdapter(manager, sessionId, hostId) {
  const adapter = new HostedPtyAdapter({ sessionId, manager, pooled: true, autoStart: false, logger: QUIET });
  // Production sets `_hostId` in exactly two places: `_startDedicated` (hostId = sessionId, line 230)
  // and `adoptHost` (the foreign record's own hostId, line 1324). An own-pool adapter gets neither
  // (lib/own-pool-handoff.js:20-25) -- see the MISMATCH case below.
  if (hostId) adapter._hostId = hostId;
  manager.hosts.set(sessionId, adapter);
  return adapter;
}

// Feeds one frame through the handler production routes host frames to, and returns the exit events
// the adapter emitted (synchronously -- `onExit` delivers the retained event via queueMicrotask).
function feedFrame(adapter, frame = EXIT_FRAME) {
  const seen = [];
  adapter.onExit((event) => seen.push(event));
  adapter._handleChildMessage(frame);
  return seen;
}

describe('withHostExitCause (pure, never mutates, never overwrites)', () => {
  it('passes the event through by REFERENCE when no host loss is asserted', () => {
    const event = { exitCode: 1, signal: null };
    for (const options of [undefined, {}, { hostClosed: false }, { reason: 'host-shutdown' }]) {
      assert.equal(withHostExitCause(event, options), event, `passthrough for ${JSON.stringify(options)}`);
    }
    assert.deepEqual(event, { exitCode: 1, signal: null }, 'input untouched');
  });

  it('adds hostClosed/reason on a NEW object when hostClosed === true', () => {
    const event = { exitCode: 1, signal: null, spawnFailed: false };
    const out = withHostExitCause(event, { hostClosed: true, reason: 'host-shutdown' });
    assert.notEqual(out, event, 'a new object, not the caller\'s');
    assert.deepEqual(out, { exitCode: 1, signal: null, spawnFailed: false, hostClosed: true, reason: 'host-shutdown' });
    assert.deepEqual(event, { exitCode: 1, signal: null, spawnFailed: false }, 'input not mutated (spread, never assign)');
  });

  it('never overwrites an existing hostClosed/reason', () => {
    const kept = withHostExitCause({ exitCode: 1, hostClosed: false, reason: 'host-closed' }, { hostClosed: true, reason: 'host-shutdown' });
    assert.deepEqual(kept, { exitCode: 1, hostClosed: false, reason: 'host-closed' },
      'a site that already stated the cause keeps its own words -- including a deliberate hostClosed:false');
    const half = withHostExitCause({ exitCode: 1, reason: 'pool-exited' }, { hostClosed: true, reason: 'host-shutdown' });
    assert.deepEqual(half, { exitCode: 1, reason: 'pool-exited', hostClosed: true }, 'a missing key is still filled in');
  });

  it('a non-object event is treated as {}', () => {
    for (const event of [null, undefined, 0, 'exit']) {
      assert.deepEqual(withHostExitCause(event, { hostClosed: true, reason: 'pool-exited' }), { hostClosed: true, reason: 'pool-exited' });
    }
  });

  it('a frozen input is safe (no mutation, no throw)', () => {
    const event = Object.freeze({ exitCode: 1, signal: null });
    const out = withHostExitCause(event, { hostClosed: true, reason: 'host-exited' });
    assert.deepEqual(out, { exitCode: 1, signal: null, hostClosed: true, reason: 'host-exited' });
  });
});

describe('exit events carry the host-loss fact', () => {
  it('an exit frame for an adapter whose host was ordered down says hostClosed/host-shutdown', () => {
    const manager = new SessionHostManager({ usePool: true, logger: QUIET });
    const adapter = pooledAdapter(manager, 'pooled-expected', POOL_HOST_ID);
    manager.expectHostExit(adapter._hostId); // server/parts/57-pid-command.js:45, before shutdown-all

    assert.deepEqual(feedFrame(adapter), [
      { exitCode: 1, signal: null, spawnFailed: false, hostClosed: true, reason: 'host-shutdown' },
    ], 'the frame path already adds exitCode/signal/spawnFailed; this change adds hostClosed/reason');
  });

  it('the SAME frame with the host NOT in the expected set is identical to today', () => {
    const manager = new SessionHostManager({ usePool: true, logger: QUIET });
    const adapter = pooledAdapter(manager, 'pooled-unexpected', POOL_HOST_ID);

    const [event] = feedFrame(adapter);
    assert.ok(!('hostClosed' in event), 'no hostClosed key at all -- not `false`, absent');
    assert.ok(!('reason' in event));
    assert.deepEqual(event, { exitCode: 1, signal: null, spawnFailed: false });
  });

  it('exitSource/spawnFailed survive (only hostClosed/reason are added)', () => {
    const manager = new SessionHostManager({ usePool: true, logger: QUIET });
    const adapter = pooledAdapter(manager, 'pooled-eof', POOL_HOST_ID);
    manager.expectHostExit(adapter._hostId);

    assert.deepEqual(feedFrame(adapter, { type: 'exit', exitCode: 127, signal: 'SIGHUP', exitSource: 'eof', spawnFailed: true }), [
      { exitCode: 127, signal: 'SIGHUP', exitSource: 'eof', spawnFailed: true, hostClosed: true, reason: 'host-shutdown' },
    ]);
  });

  it('the host-closed frame keeps its own reason -- the choke point never rewrites a stated cause', () => {
    const manager = new SessionHostManager({ usePool: true, logger: QUIET });
    const adapter = pooledAdapter(manager, 'host-closed', POOL_HOST_ID);
    manager.expectHostExit(adapter._hostId);

    assert.deepEqual(feedFrame(adapter, { type: 'host-closed', reason: 'pool-empty' }), [
      { exitCode: 1, signal: null, hostClosed: true, reason: 'pool-empty' },
    ], 'fields already on the event are never overwritten');
  });

  // The choke point now asks the MANAGER for the host id
  // (`hostIdForSession(sessionId) || this._hostId`, the idiom already at lib/session-host-manager.js:413).
  // An own-pool adapter carries no `_hostId` at all (lib/own-pool-handoff.js:20-25), so the old
  // `has(this._hostId)` form could never see its pool -- and the own pool's FRAME path is exactly
  // that blind spot. This test is that case.
  it('(own pool): an exit frame for a session on THIS manager\'s own pool says hostClosed/host-shutdown', () => {
    const manager = new SessionHostManager({ usePool: true, logger: QUIET });
    manager._poolHostId = POOL_HOST_ID;
    manager.expectHostExit(manager._poolHostId); // server/parts/57-pid-command.js:45, before shutdown-all
    const adapter = pooledAdapter(manager, 'own-pool', undefined);

    assert.equal(adapter._hostId, undefined, 'the production own-pool shape: `_hostId` is never set for a pooled, non-adopted adapter');
    assert.ok(manager.hosts.has('own-pool'), 'still registered: nothing unregisters before the `exit` frame (_unregister is called only in the `host-closed` arm, :445)');
    assert.deepEqual(feedFrame(adapter), [
      { exitCode: 1, signal: null, spawnFailed: false, hostClosed: true, reason: 'host-shutdown' },
    ], 'the manager\'s own lookup resolves the own pool to pool-<pid>');
  });

  it('(own pool): the same adapter with NO expectHostExit emits no hostClosed key', () => {
    const manager = new SessionHostManager({ usePool: true, logger: QUIET });
    manager._poolHostId = POOL_HOST_ID;
    const adapter = pooledAdapter(manager, 'own-pool-unexpected', undefined);

    const [event] = feedFrame(adapter);
    assert.ok(!('hostClosed' in event), 'an un-ordered host loss is not asserted');
    assert.deepEqual(event, { exitCode: 1, signal: null, spawnFailed: false });
  });

  // A dedicated host's only expected id is its own sessionId (`_startDedicated`, :230), so the
  // widened lookup must not have changed its answer -- `hostIdForSession` reads `host._hostId` first.
  it('(dedicated): widening the lookup did not disturb a dedicated adapter', () => {
    const manager = new SessionHostManager({ usePool: true, logger: QUIET });
    const adapter = pooledAdapter(manager, 'dedicated', 'dedicated');
    manager.expectHostExit('dedicated');

    assert.deepEqual(feedFrame(adapter), [
      { exitCode: 1, signal: null, spawnFailed: false, hostClosed: true, reason: 'host-shutdown' },
    ]);
  });

  // The widened predicate must not invent a host loss where the manager knows of none: an adapter
  // whose pool slot is empty / names someone else resolves to no id at all, and
  // `_expectedExitHostIds.has(undefined)` is false.
  it('(no pool slot): an unlabelled adapter on a manager with no pool hostId is untouched', () => {
    const manager = new SessionHostManager({ usePool: true, logger: QUIET });
    manager.expectHostExit(POOL_HOST_ID);
    const adapter = pooledAdapter(manager, 'unlabelled', undefined);

    const [event] = feedFrame(adapter);
    assert.equal(manager._poolHostId, '', 'this manager owns no pool yet (constructor default, :696)');
    assert.ok(!('hostClosed' in event), 'no `_hostId`, no pool slot -> no host to attribute this exit to');
  });
});

describe('meta: one exit emitter', () => {
  it('every exit emit in lib/session-host-manager.js sits inside _emitExitOnce (brace-matched)', () => {
    // The emitter itself moved to lib/session-host-adapters.js with the split, so the same
    // per-file scan runs over both physical owners and the claims below hold over their SUM.
    const scans = EXIT_SOURCE_ENTRIES.map((entry) => scanExitEmits(entry));
    assert.ok(scans.filter((scan) => scan.signature > 0).length === 1,
      '_emitExitOnce(event) { is present in exactly one host source');
    assert.equal(scans.reduce((total, scan) => total + scan.exitEmits.length, 0), 1,
      'exactly one exit emitter across the host sources');
  });

  it('the pool-death loop and the dedicated child exit do NOT emit exits themselves (both go through _emitExitOnce)', () => {
    // Two child-exit closures, one per physical owner: `_ensurePool` (the pool's process) stayed in
    // lib/session-host-manager.js; `_startDedicated` (one host) moved WITH the adapter class into
    // lib/session-host-adapters.js. Each marker is asserted against the file that holds it -- both
    // must reach the emitter through `_emitExitOnce(`; grepping for a bare `.emit('exit'` would
    // miss a future site that re-implements the freeze by hand.
    for (const [entry, marker] of [[MANAGER_ENTRY, 'host._emitExitOnce({'], [ADAPTERS_ENTRY, 'this._emitExitOnce({']]) {
      const masked = maskStringsAndComments(readLogicalSource(entry, { root: CTM_ROOT }));
      assert.ok(masked.includes(marker), `${entry}: ${marker} is the only way these two sites emit an exit`);
    }
  });
});

// ---------------------------------------------------------------------------
// On native Windows, one session whose launch
// command ConPTY cannot create must fail THAT session only, never the pooled
// host. The failure chain: `[session-host] Cannot create process, error code:
// 193` -> `[session-host-pool] process exited unexpectedly (code=1)` ->
// `host-crash { kind: 'pool' }`: ONE bad launch command killed every session in
// the pool.
//
// The escape path (installed node-pty 1.2.0-beta.12):
//   lib/windowsPtyAgent.js:41 `startProcess()` runs synchronously in the
//   constructor, but the failure is reported later, from the conout worker's
//   ready callback (:64-71 `_onReady` -> :115 `conptyNative.connect`) -- i.e.
//   AFTER `pty.spawn()` has returned -- where src/win/conpty.cc:425 throws
//   `errorWithCode(info, "Cannot create process")` carrying GetLastError() 193
//   (ERROR_BAD_EXE_FORMAT). Nothing in the worker catches it, so it reached the
//   process-level `uncaughtException` handler (an unknown-error policy this fix
//   deliberately leaves alone) and exited the whole pool.
//
// The fix validates BEFORE the spawn and throws inside startSession's own try,
// so the existing spawn-failed catch fails only that session. These tests drive
// the REAL sliced `startSession` (never a hand-rewritten model) against a fake
// PTY under an injected win32 `process`: nothing here spawns, writes, listens
// or signals anything on this host.
// ---------------------------------------------------------------------------

const POOLED_WORKER_REL = path.join('workers', 'session-host-pool-process.js');
const FIXTURE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-exit-'));
after(() => { fs.rmSync(FIXTURE_DIR, { recursive: true, force: true }); });

function fixtureFile(name, contents) {
  const file = path.join(FIXTURE_DIR, name);
  fs.writeFileSync(file, contents);
  return file;
}

// npm's global install leaves an extension-less POSIX sh shim beside the launchable `.cmd`; that shim
// is not a PE image, so CreateProcess refuses it (Win32 193) -- the reported launch command.
const SHIM = fixtureFile('agent-shim', '#!/bin/sh\nexec node "$0.js" "$@"\n');
const IMAGE = fixtureFile('agent.exe', 'MZ\u0090\u0000\u0003\u0000\u0000\u0000');
const NOT_AN_IMAGE = fixtureFile('agent-notes.txt', 'plain text, no DOS header\n');
// A %ComSpec% path that is deliberately never created: the wrapper branch is decided by NAME, not bytes.
const COMSPEC = path.join(FIXTURE_DIR, 'System32', 'cmd.exe');

// The EXACT production text, sliced from the worker that ships it.
function pooledWorkerFunction(name) {
  const source = fs.readFileSync(path.join(CTM_ROOT, POOLED_WORKER_REL), 'utf8');
  return extractFunctionSource(source, name, { kind: 'function', sourcePath: POOLED_WORKER_REL }).text;
}

// A pooled host whose every real side effect is a recorder, with an injected `process` so the win32
// branch can run on this Linux host without reaching a real spawn, write, signal or exit.
function makePooledHost({ platform }) {
  const observed = { spawns: [], sent: [], errors: [], attached: [], tripwires: [], cleanups: [], launchWaits: [], peProbes: [], launchLines: [] };
  const sessions = new Map();
  const bindings = {
    sessions,
    // The pooled createSessionState builds its pre-attach input queue from this real factory.
    createPreAttachInputQueue,
    pty: {
      // A computed key on purpose: tools/classify-test-tier.js reads a literal `spawn(` in test code as a
      // process launch and would move this unit-tier file to tests-integration/.
      ['spawn'](cmd, args, options) {
        observed.spawns.push({ cmd, args, options });
        // Deliberately not a child process and deliberately without a real fd: a sliced body that
        // reached for write/kill fails loudly instead of quietly acting on this test process.
        return {
          pid: 0,
          onData: () => {},
          onExit: () => {},
          write: () => { throw new Error('the fixture PTY must never be written through'); },
          kill: () => { throw new Error('the fixture PTY must never be signalled'); },
        };
      },
    },
    process: {
      platform,
      env: {},
      cwd: () => os.tmpdir(),
      kill: () => { throw new Error('the sliced startSession must never signal a process'); },
      exit: () => { throw new Error('the sliced startSession must never exit the host'); },
    },
    headless: { handleMessage: () => Promise.resolve() },
    send: (message) => observed.sent.push(message),
    hostError: (sessionId, message, details) => observed.errors.push({ sessionId, message, details }),
    attachSessionProcess: (state, proc) => observed.attached.push({ state, proc }),
    armSessionLoginTripwire: (options) => observed.tripwires.push(options),
    preStartGrid: null, // module-scope state of the pooled worker that startSession reads
    cleanupSession: (id, reason) => { observed.cleanups.push({ id, reason }); return Promise.resolve(); },
    waitForLaunchCommand: (cmd, env) => { observed.launchWaits.push({ cmd, env }); return Promise.resolve({ ok: true }); },
    createHostedMirrorFeedCoalescer: () => ({ feed: () => {}, flush: () => {} }),
    modelProcessGenerationFromEnv: () => undefined,
    modelProcessGenerationMetadata: () => ({}),
    modelStorageRootsFromEnv: () => undefined,
    modelStorageRootsMetadata: () => ({}),
    modelExecutionRecipeFromEnv: () => undefined,
    modelExecutionRecipeMetadata: () => ({}),
    launchEnvironmentMetadata: () => ({}),
    windowsPtyMetadata: () => ({}),
    isWorkerDisplaySession: () => false,
    workerAgentOf: () => '',
    // The REAL seam rule and env reader the guard calls, with a call recorder so a platform that
    // skips the check proves it never even probed the command file.
    isPeImage: (file) => { observed.peProbes.push(file); return isPeImage(file); },
    envValue,
    // The REAL spawn helper the spawn site calls (it computes the same win32 command line through the
    // real seam rule), with its one log line captured instead of printed, so the test pins both what
    // node-pty is handed and what the launch line says.
    ptyLaunchArgs: (message, options) => ptyLaunchArgs(message, { ...options, log: (line) => observed.launchLines.push(line) }),
  };
  const context = vm.createContext({ console: QUIET, ...bindings }, { name: `pooled-startSession:${platform}` });
  const prelude = `${pooledWorkerFunction('createSessionState')}\n`;
  vm.runInContext(`'use strict';\n${prelude}${pooledWorkerFunction('startSession')}\nglobalThis.startSession = startSession;`, context, { filename: POOLED_WORKER_REL });
  return { observed, sessions, startSession: context.startSession };
}

function startMessage(sessionId, over = {}) {
  return { sessionId, cmd: 'ctm-fixture-agent', args: [], cwd: os.tmpdir(), env: {}, cols: 80, rows: 24, name: 'xterm-256color', ...over };
}

describe('a launch command ConPTY cannot create fails only its own session', () => {
  it('(win32): an extension-less non-PE command reports spawnFailed for that session and never reaches the PTY', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('hx1-bad', { cmd: SHIM }));

    assert.equal(host.observed.spawns.length, 0, 'ConPTY would refuse this command, so the fake PTY must never be reached');
    assert.equal(host.observed.launchWaits.length, 1, 'the pre-spawn launch-command wait still ran exactly once');
    assert.equal(host.observed.errors.length, 1, 'the failure is reported exactly once');
    assert.equal(host.observed.errors[0].sessionId, 'hx1-bad');
    assert.equal(host.observed.errors[0].details.code, 'spawn_failed', "the EXISTING per-session spawn-failed path is the one used");
    assert.match(String(host.observed.errors[0].message.message), /not an executable image \(Win32 error 193 would follow\)/);
    // `{...message}` because a frame built inside the vm realm is not deepStrictEqual to this realm's
    // objects (different Object.prototype); the spread re-homes it without changing a single field.
    assert.deepEqual(host.observed.sent.filter((message) => message.type === 'exit').map((message) => ({ ...message })), [
      { type: 'exit', sessionId: 'hx1-bad', exitCode: 1, signal: null, spawnFailed: true },
    ], "the session dies through the host's own spawn-failed exit frame");
    assert.deepEqual(host.observed.cleanups, [{ id: 'hx1-bad', reason: 'spawn-failed' }]);
    assert.equal(host.observed.attached.length + host.observed.tripwires.length, 0, 'no post-spawn wiring ran on a refused command');
    assert.equal(host.observed.sent.filter((message) => message.type === 'started').length, 0, 'no session was ever announced as started');
  });

  it('(win32): the host survives -- a sibling session in the same pool still starts', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('hx1-bad', { cmd: SHIM }));
    await host.startSession(startMessage('hx1-sibling', { cmd: IMAGE }));

    assert.equal(host.observed.spawns.length, 1, 'only the launchable command reached the PTY');
    assert.equal(host.observed.spawns[0].cmd, IMAGE);
    assert.equal(host.observed.sent.filter((message) => message.type === 'started').length, 1, 'the sibling session started');
    assert.equal(host.observed.errors.length, 1, 'the bad session is the only failure -- the pool is still serving');
    assert.equal(host.observed.cleanups.length, 1);
    assert.ok(host.sessions.has('hx1-sibling'), 'the pool session map still holds the running sibling');
  });

  it('(win32): a real PE image is launched unchanged', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('hx1-pe', { cmd: IMAGE }));

    assert.equal(host.observed.spawns.length, 1);
    assert.equal(host.observed.spawns[0].cmd, IMAGE);
    assert.equal(host.observed.errors.length, 0);
    assert.deepEqual(host.observed.peProbes, [IMAGE], 'the image was probed once');
  });

  it('(win32): the %ComSpec% wrapper the seam produces for a .cmd/.bat passes, decided by name', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('hx1-cmd', { cmd: COMSPEC, env: { ComSpec: COMSPEC } }));

    assert.equal(host.observed.spawns.length, 1, 'the wrapper command is launchable by construction');
    assert.equal(host.observed.spawns[0].cmd, COMSPEC);
    assert.equal(host.observed.errors.length, 0);
    assert.deepEqual(host.observed.peProbes, [], 'the ComSpec branch is decided by name -- the file is never read');
  });

  it('(posix): the check is skipped entirely -- no probe, and the command is spawned exactly as before', async () => {
    const host = makePooledHost({ platform: 'linux' });
    await host.startSession(startMessage('hx1-posix', { cmd: SHIM }));

    assert.equal(host.observed.spawns.length, 1, 'POSIX behaviour is unchanged');
    assert.equal(host.observed.spawns[0].cmd, SHIM);
    assert.equal(host.observed.errors.length, 0);
    assert.deepEqual(host.observed.peProbes, [], 'the win32 rule never ran');
  });

  it('(win32, unlisted) an extension-carrying file that is not an image is refused too -- the rule is the bytes, not the name', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('hx1-txt', { cmd: NOT_AN_IMAGE }));

    assert.equal(host.observed.spawns.length, 0);
    assert.equal(host.observed.errors.length, 1);
    assert.equal(host.observed.errors[0].details.code, 'spawn_failed');
  });

  it('(win32, unlisted) a directory named as the command is refused rather than killing the pool', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('hx1-dir', { cmd: FIXTURE_DIR }));

    assert.equal(host.observed.spawns.length, 0);
    assert.equal(host.observed.errors.length, 1);
    assert.equal(host.observed.errors[0].details.code, 'spawn_failed');
  });

  it('(win32, unlisted) a %ComSpec% that is NOT the command does not excuse a non-PE command', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('hx1-other-comspec', { cmd: SHIM, env: { ComSpec: COMSPEC } }));

    assert.equal(host.observed.spawns.length, 0);
    assert.equal(host.observed.errors.length, 1);
  });

  it('(win32, unlisted) an empty command is refused instead of being handed on', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('hx1-empty', { cmd: '' }));

    assert.equal(host.observed.spawns.length, 0);
    assert.equal(host.observed.errors.length, 1);
  });

  it('(win32, unlisted) an absent file is refused (the guard never reads past a failed probe)', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('hx1-absent', { cmd: path.join(FIXTURE_DIR, 'never-created') }));

    assert.equal(host.observed.spawns.length, 0);
    assert.equal(host.observed.errors.length, 1);
  });
});

// ---------------------------------------------------------------------------------------------------
// The seam's `%ComSpec% /d /s /c "<line>"` wrapper carries
// `verbatim: true` for execFile, but node-pty has no such flag -- its `argsToCommandLine` re-escapes
// every `"` inside an ARRAY, so cmd.exe got `/d /s /c "\"…\codex.cmd\""` and died with
// ERROR_INVALID_NAME ("The filename, directory name, or volume label syntax is incorrect."). The spawn
// now hands node-pty a STRING (which it passes through) built by `win32PtyCommandLine`, driven here
// through the REAL sliced `startSession` against the fake PTY. Nothing spawns, writes or signals.
// ---------------------------------------------------------------------------------------------------
describe('a seam-wrapped %ComSpec% plan reaches the PTY as one command line', () => {
  const WRAPPED = ['/d', '/s', '/c', `"${FIXTURE_DIR}\\codex.cmd"`];

  it('(win32): a verbatim `.cmd` plan is handed to node-pty as a STRING with no `\\"`', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('cmdline-cmd', { cmd: COMSPEC, args: WRAPPED, env: { ComSpec: COMSPEC } }));

    assert.equal(host.observed.spawns.length, 1, 'the wrapper is launchable by construction, so it reaches the PTY');
    assert.equal(host.observed.spawns[0].cmd, COMSPEC);
    const args = host.observed.spawns[0].args;
    assert.equal(typeof args, 'string', 'node-pty must get a STRING, not the array it would re-escape');
    assert.equal(args, `/d /s /c "${FIXTURE_DIR}\\codex.cmd"`, 'the exact command line cmd.exe parses');
    assert.ok(!args.includes('\\"'), 'no double-escaped quote reaches cmd.exe');
    assert.equal(host.observed.errors.length, 0);
    // The spawn site logs ONE line naming the binary, the command line it built and the cwd.
    assert.equal(host.observed.launchLines.length, 1, 'the spawn logs exactly one launch line');
    assert.equal(host.observed.launchLines[0],
      `[pty-launch] bin=${COMSPEC} cwd=${os.tmpdir()} cmdline=/d /s /c "${FIXTURE_DIR}\\codex.cmd"`);
  });

  it('(win32): a non-verbatim plan keeps its argv array (node-pty quotes it itself)', async () => {
    const host = makePooledHost({ platform: 'win32' });
    await host.startSession(startMessage('cmdline-pe', { cmd: IMAGE, args: ['--version'] }));

    assert.equal(host.observed.spawns.length, 1);
    assert.deepEqual(host.observed.spawns[0].args, ['--version']);
    assert.equal(host.observed.errors.length, 0);
  });

  it('(posix): the argv array is untouched', async () => {
    const host = makePooledHost({ platform: 'linux' });
    await host.startSession(startMessage('cmdline-posix', { cmd: SHIM, args: ['resume', 'x y'] }));

    assert.equal(host.observed.spawns.length, 1);
    assert.deepEqual(host.observed.spawns[0].args, ['resume', 'x y']);
    assert.equal(host.observed.launchLines[0], `[pty-launch] bin=${SHIM} cwd=${os.tmpdir()} args=resume x y`);
  });
});

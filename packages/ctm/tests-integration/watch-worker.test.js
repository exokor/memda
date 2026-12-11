'use strict';

// Acceptance tests for the watch worker (workers/watch-worker.js) and its main-thread client
// (lib/watch-worker-client.js).
//
// macOS-gated on purpose. The defect is macOS-specific: libuv serves every directory fs.watch in
// a process from ONE FSEventStream per uv_loop_t, and `uv__fsevents_close` blocks the calling
// thread on `uv_sem_wait` until that stream has been destroyed, recreated and started again with
// every remaining path (src/unix/fsevents.c). With many watchers open that close can dominate a
// main-thread sample window. Linux
// (inotify) has no per-loop shared stream, so the ordering claim this file asserts is meaningless
// there; the suite skips with a reason instead of pretending.
//
// Everything is a real forked child process (the exit-wedge work moved the transport
// off worker_threads), real FSEvents and real directories under a private
// `fs.mkdtempSync(os.tmpdir())` root (never ~/.claude, never in-tree). Props are event-driven;
// the close() times are logged, not bounded. The ONE exception is the exit-cost test, which is about
// exit cost and therefore has to measure wall time — that IS its verdict.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { waitFor } = require('../../../tools/wait-for');
// Every test that waits on a real delivered
// fs.watch event guards on the host precondition first, so a degraded FSEvents host reports
// INCONCLUSIVE (rc 3) instead of a red test.
const { requireHostFsEvents } = require('../../../tools/host-precondition');
const { createWatchClient } = require('../lib/watch-worker-client');

const MACOS = process.platform === 'darwin';
const WATCHED_DIR_COUNT = 200;
const CLOSED_DIR_COUNT = 20;
// A bounded probe count keeps a genuinely dead watcher from writing files until the tier hang
// guard fires (the same shape as tests-integration/fs-watcher-provider-roots.test.js).
const MAX_PROBES = 100;

let root = '';
const clients = [];

function makeDirs(count, prefix) {
  const dirs = [];
  for (let index = 0; index < count; index += 1) {
    const dir = path.join(root, `${prefix}-${String(index).padStart(4, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    dirs.push(dir);
  }
  return dirs;
}

// The worker installs its native watch asynchronously after the postMessage, so the first probe
// write can land before the watch exists. Write a fresh probe file on every poll until the
// listener has seen one — bounded, event-driven, no sleep. `match` picks the event that counts:
// FSEvents may also deliver an event from just before the stream started (the fixture's own
// mkdir of the dir), which says nothing about whether this watch delivers.
async function waitForDelivery(events, dir, label, match = () => true) {
  let probes = 0;
  await waitFor(() => {
    if (events.some(match)) return true;
    if (probes >= MAX_PROBES) throw new Error(`${label}: no fs.watch event after ${probes} probe files in ${dir}`);
    fs.writeFileSync(path.join(dir, `probe-${probes}.jsonl`), '{"type":"user"}\n');
    probes += 1;
    return false;
  }, { label });
  return events.find(match);
}

const EXIT_WATCHER_COUNT = 300;

// The exit-cost harness. The script below is written into this suite's private
// temp root and run as its own process; it uses the REAL client (no seam), opens `count` watchers
// on fresh dirs, confirms the watch child actually holds them (one probe event per dir — a
// `process.exit` measured while the child had not yet attached anything would prove nothing),
// prints ONE json line, and then:
//   kill-exit → killForExit(); process.exit(42)   (the exit door)
//   exit      → process.exit(42) alone            (no kill: the child must still not survive)
//   none      → nothing                            (the unref contract — must drain itself)
const SPAWN_CHILD_SCRIPT = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const { createWatchClient } = require(process.argv[2]);",
  "const dirRoot = process.argv[3];",
  "const count = Number(process.argv[4]) || 1;",
  "const mode = process.argv[5] || 'none';",
  "fs.mkdirSync(dirRoot, { recursive: true });",
  "const dirs = [];",
  "for (let index = 0; index < count; index += 1) { const dir = path.join(dirRoot, 'd-' + index); fs.mkdirSync(dir, { recursive: true }); dirs.push(dir); }",
  "const client = createWatchClient();",
  "const seen = new Set();",
  "for (const dir of dirs) client.watch(dir, {}, () => { seen.add(dir); });",
  "(async () => {",
  "  let probes = 0;",
  "  while (mode !== 'none' && seen.size < count && probes < 100) {",
  "    for (const dir of dirs) if (!seen.has(dir)) fs.writeFileSync(path.join(dir, 'probe-' + probes + '.jsonl'), '{\"type\":\"user\"}\\n');",
  "    probes += 1;",
  "    await new Promise((resolve) => setTimeout(resolve, 25));",
  "  }",
  "  const stats = client.stats();",
  "  process.stdout.write(JSON.stringify({ ready: mode === 'none' || seen.size === count, live: stats.live, opened: stats.opened, childPid: stats.childPid, probes }) + '\\n');",
  "  if (mode === 'kill-exit') { client.killForExit(); process.exit(42); }",
  "  if (mode === 'exit') process.exit(42);",
  "})();",
].join('\n');

// Runs SPAWN_CHILD_SCRIPT and resolves once it has exited. `exitMs` is measured from the moment
// the ready line reached this process to the child's 'exit' — the exit-cost verdict.
function runExitScript(mode, count) {
  const scriptPath = path.join(root, `watch-exit-${mode}.js`);
  fs.writeFileSync(scriptPath, SPAWN_CHILD_SCRIPT);
  const clientPath = require.resolve('../lib/watch-worker-client');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, clientPath, path.join(root, `exit-${mode}`), String(count), mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let ready = null;
    let readyAt = 0;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* expected: the script may have exited between the timer firing and the kill */ }
      reject(new Error(`exit script (${mode}) did not finish within 60 s; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
    }, 60000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (ready) return;
      const line = stdout.split('\n').find((candidate) => candidate.includes('"ready"'));
      if (!line) return;
      try { ready = JSON.parse(line); readyAt = Date.now(); } catch { /* expected: a partial line — the next chunk completes it */ }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ ready: !!(ready && ready.ready), readyLine: ready, exitCode: code, signal, exitMs: readyAt ? Date.now() - readyAt : null, stdout, stderr });
    });
  });
}

describe('watch worker (directory watchers off the main thread)', () => {
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-watch-worker-'));
  });

  after(() => {
    for (const client of clients.splice(0)) client.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('20 close() calls return before their unwatch acks, and a still-watched dir keeps delivering', async (t) => {
    if (!(await requireHostFsEvents(t))) return;
    if (!MACOS) return t.skip('FSEvents is macOS-only');

    const dirs = makeDirs(WATCHED_DIR_COUNT, 'watched');
    const client = createWatchClient();
    clients.push(client);

    const handles = dirs.map((dir) => client.watch(dir, {}, () => {}));
    assert.equal(handles.length, WATCHED_DIR_COUNT);
    assert.equal(client.stats().live, WATCHED_DIR_COUNT, 'every dir is live on the client');
    assert.equal(new Set(handles.map((handle) => handle.id)).size, WATCHED_DIR_COUNT, 'each dir gets its own id');

    // The interleaved record of both sides of the ordering claim: `close` entries are pushed by
    // the loop below, `ack` entries by the worker's `{op:'unwatched'}` message as it arrives.
    // Attached here, before the loop: an ack can only exist after a close, so nothing can be
    // missed and no earlier message can be mistaken for one.
    const sequence = [];
    const child = client._child;
    assert.ok(child, 'the first watch() forks the watch child');
    child.on('message', (message) => {
      if (message && message.op === 'unwatched') sequence.push({ kind: 'ack', id: message.id });
    });

    const closing = handles.slice(0, CLOSED_DIR_COUNT);
    const closeReturnMs = [];
    for (const handle of closing) {
      const startedAt = Date.now();
      handle.close();
      closeReturnMs.push(Date.now() - startedAt);
      sequence.push({ kind: 'close', id: handle.id });
    }

    // The claim: close() posts `{op:'unwatch'}` and returns — it never waits for the child.
    assert.equal(sequence.length, CLOSED_DIR_COUNT, 'the close loop must be synchronous: no ack may interleave');
    assert.equal(client.stats().closed, 0, 'no unwatch ack may have been processed while close() was running');
    assert.equal(client.stats().live, WATCHED_DIR_COUNT - CLOSED_DIR_COUNT, 'closed handles leave the live set immediately');

    await waitFor(() => client.stats().closed === CLOSED_DIR_COUNT, { label: `${CLOSED_DIR_COUNT} unwatch acks` });

    const ackIds = sequence.filter((entry) => entry.kind === 'ack').map((entry) => entry.id).sort((a, b) => a - b);
    assert.deepEqual(ackIds, closing.map((handle) => handle.id).sort((a, b) => a - b), 'every closed id is acked exactly once');
    for (const [index, entry] of sequence.entries()) {
      if (entry.kind !== 'close') continue;
      const ackIndex = sequence.findIndex((other) => other.kind === 'ack' && other.id === entry.id);
      assert.ok(ackIndex > index, `handle ${entry.id}: the child ack must arrive after close() returned`);
    }

    // Evidence, not a verdict: the measured close() return times, and the client counters.
    console.log('[watch-worker] close() return times (ms):', JSON.stringify(closeReturnMs));
    console.log('[watch-worker] stats:', JSON.stringify(client.stats()));

    // A dir that is still watched must keep delivering (eventType, filename) to its listener.
    const targetDir = dirs[dirs.length - 1];
    const delivered = [];
    const liveHandle = client.watch(targetDir, {}, (eventType, filename) => delivered.push({ eventType, filename }));
    liveHandle.on('error', (error) => delivered.push({ error }));
    const first = await waitForDelivery(delivered, targetDir, 'an event from a still-watched dir after 20 closes');
    assert.equal(first.error, undefined, 'a live watcher must not error');
    assert.equal(typeof first.eventType, 'string');
    assert.ok(typeof first.filename === 'string' && first.filename.endsWith('.jsonl'), `filename must be the raw string name, got ${JSON.stringify(first.filename)}`);
  });

  it('a missing dir reports ENOENT with syncAttach, asynchronously and never as a throw', async () => {
    const client = createWatchClient();
    clients.push(client);
    const missing = path.join(root, 'does-not-exist');
    const errors = [];

    let handle = null;
    assert.doesNotThrow(() => {
      handle = client.watch(missing, {}, () => {
        throw new Error('no event may be delivered for a directory that does not exist');
      });
    }, 'watch() must not throw for a missing directory');
    handle.on('error', (error) => errors.push(error));

    await waitFor(() => errors.length === 1, { label: "the client's async ENOENT 'error'" });
    assert.equal(errors[0].code, 'ENOENT');
    assert.equal(errors[0].syncAttach, true, 'a synchronous fs.watch throw is reported as syncAttach');
    assert.equal(client.stats().errors, 1);
    assert.equal(client.stats().live, 0, 'a failed attach leaves no live handle');
    assert.doesNotThrow(() => handle.close(), 'close() on an errored handle is a no-op');
  });

  it('a child exit fails every live handle with WATCH_WORKER_EXIT, and the next watch() forks a new child', async (t) => {
    if (!(await requireHostFsEvents(t))) return;
    const client = createWatchClient();
    clients.push(client);
    const dirs = makeDirs(3, 'exit');
    const errors = new Map();
    const handles = dirs.map((dir) => client.watch(dir, {}, () => {}));
    for (const handle of handles) handle.on('error', (error) => errors.set(handle.id, error));

    const child = client._child;
    assert.ok(child, 'the client owns a watch child');
    assert.equal(client.stats().childAlive, true);
    assert.ok(client.stats().childPid > 0, 'stats() exposes the child pid');
    child.kill('SIGKILL');

    await waitFor(() => errors.size === handles.length, { label: 'WATCH_WORKER_EXIT on every live handle' });
    for (const [id, error] of errors) assert.equal(error.code, 'WATCH_WORKER_EXIT', `handle ${id}`);
    assert.equal(client.stats().childAlive, false, 'the dead child is forgotten');
    assert.equal(client.stats().childPid, 0, 'no child pid once the child is gone');
    assert.equal(client.stats().live, 0, 'every live handle is marked closed');

    // The next watch() lazily forks a fresh child and delivers events again.
    const targetDir = dirs[0];
    const delivered = [];
    const errorsAfterRestart = [];
    const restarted = client.watch(targetDir, {}, (eventType, filename) => delivered.push({ eventType, filename }));
    restarted.on('error', (error) => errorsAfterRestart.push(error));
    assert.equal(client.stats().childAlive, true, 'watch() forks a new child');
    assert.ok(client.stats().childPid > 0, 'the new child has a pid');
    assert.notEqual(client._child, child, 'the replacement is a different process object');
    assert.equal(client.stats().live, 1);

    // A probe event is the proof; an earlier event for the fixture's own mkdir (flaky-recurrence
    // 5x in 14 days on a loaded host, filename not a probe) is tolerated, not asserted on.
    const isProbe = (event) => typeof event.filename === 'string' && /^probe-\d+\.jsonl$/.test(event.filename);
    const first = await waitForDelivery(delivered, targetDir, 'a probe event after the child was restarted', isProbe);
    assert.deepEqual(errorsAfterRestart, [], 'the restarted child must not error');
    assert.ok(first.filename.endsWith('.jsonl'));
  });

  it('killForExit() + process.exit(42) with 300 live watchers ends in < 1000 ms', async (t) => {
    if (!(await requireHostFsEvents(t))) return;
    if (!MACOS) return t.skip('the exit cost is macOS/FSEvents-specific');
    const result = await runExitScript('kill-exit', EXIT_WATCHER_COUNT);
    assert.equal(result.ready, true, `the script must confirm every watcher is live first (stderr: ${result.stderr})`);
    assert.equal(result.readyLine.live, EXIT_WATCHER_COUNT, 'all watchers are live in the client');
    assert.ok(result.readyLine.childPid > 0, 'the client owns a watch child');
    console.log(`[watch-worker] exit after killForExit() took ${result.exitMs} ms (${EXIT_WATCHER_COUNT} watchers, child pid ${result.readyLine.childPid}, probes ${result.readyLine.probes})`);
    assert.equal(result.exitCode, 42, 'the script exits with the CTM restart code');
    assert.ok(result.exitMs < 1000, `exit took ${result.exitMs} ms — the transport is not a killable child process`);
  });

  it('without killForExit() the process still exits and no watch child survives it', async (t) => {
    if (!(await requireHostFsEvents(t))) return;
    if (!MACOS) return t.skip('the exit cost is macOS/FSEvents-specific');
    const result = await runExitScript('exit', EXIT_WATCHER_COUNT);
    assert.equal(result.ready, true, `the script must confirm every watcher is live first (stderr: ${result.stderr})`);
    const childPid = result.readyLine.childPid;
    assert.ok(childPid > 0, 'the script printed its watch child pid before exiting');
    assert.equal(result.exitCode, 42, 'the script still exits with 42');
    // The child leaves on 'disconnect' when its parent exits, so no orphan is left behind.
    await waitFor(() => {
      try { process.kill(childPid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
    }, { intervalMs: 50, label: `watch child ${childPid} to be gone after its parent exited` });
  });

  it('a script that only calls watch() exits on its own (unref contract)', async () => {
    const result = await runExitScript('none', 5);
    assert.equal(result.ready, true, `the script must report ready (stderr: ${result.stderr})`);
    assert.ok(result.readyLine.childPid > 0, 'a child WAS forked — the process still exited by itself');
    console.log(`[watch-worker] unref'd client exited by itself after ${result.exitMs} ms`);
    assert.equal(result.exitCode, 0, 'an unref\'d watch client must not hold the process open');
  });
});

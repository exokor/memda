'use strict';
// Regression (nightly Linux host portability):
// Both Memda config watchers used to read the file
// and only then arm their poll, and `fs.watchFile`'s libuv fs_poll adopts its
// FIRST successful stat as the baseline with no callback (src/fs-poll.c:
// busy_polling starts at 0). Any write landing between the read and the first
// stat was therefore adopted silently and never reported — reproduced 3/3 with
// the real modules before the fix, whose two cases
// plus the `_reattach` -> `start()` silent-overwrite case are turned into tests
// here. The fix compares the path against the stamp of the bytes the caller
// APPLIED (packages/agent/lib/applied-file-stamp.js) instead of against its own first
// stat, so the window does not exist.
//
// Poll interval is 100 ms (as the reproduction used); every wait is a bounded
// `waitFor`, never a bare sleep. The 10 s deadlines are hang guards: the work
// they cover is one poll interval plus the debounce (400/500 ms).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');
const { ConfigWatcher } = require('../lib/config-watcher');
const { readStamped } = require('../lib/applied-file-stamp');
const { installConfigWatcher } = require('../workers/mcp-gateway-process');

const POLL_MS = 100;
const WAIT_MS = 10_000;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-applied-stamp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A watcher handle whose events never arrive — the fseventsd-event-table
// overflow failure mode (an fseventsd event-table overflow).
function deafWatcher() {
  return { on() { return this; }, close() {} };
}

// Counts how many times a real (unfaked) interval registered during this test
// actually fired, so "five poll intervals" is an observed fact rather than a
// clock reading. The real timer is still the caller of the tick.
function countIntervalTicks(t) {
  const realSetInterval = globalThis.setInterval;
  const state = { count: 0 };
  t.mock.method(globalThis, 'setInterval', (fn, ms) => realSetInterval(() => {
    state.count += 1;
    fn();
  }, ms));
  return state;
}

test('(gateway): a write between the applied read and the poll arm is still reported', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'mcp-gateway.json');
  fs.writeFileSync(configPath, '{"port":0,"servers":{"svcA":{"command":"node"}}}');

  // main()'s read: the bytes this process applied. The rewrite below lands in
  // the gap between that read and installConfigWatcher() arming (production:
  // loadBackend() spawns the downstream servers there), so no fs.watch event
  // can exist for it — only the applied-stamp poll can see it.
  const appliedRead = readStamped(configPath);
  fs.writeFileSync(configPath, '{"port":0,"servers":{"svcB":{"command":"node"}}}');

  let appliedStamp = appliedRead.stamp;
  let reloads = 0;
  const watcher = installConfigWatcher(configPath, () => {
    reloads += 1;
    appliedStamp = readStamped(configPath).stamp; // what reloadConfig() does with load.stamp
  }, POLL_MS, () => appliedStamp);
  t.after(() => watcher.stop());

  await waitFor(() => reloads >= 1, {
    intervalMs: 25,
    timeoutMs: WAIT_MS,
    label: 'the applied-stamp poll reports a write that landed in the read -> arm window',
  });
  assert.equal(reloads, 1, 'exactly one poll-driven reload: the rewrite produced no fs.watch event at all');
  assert.equal(appliedStamp, readStamped(configPath).stamp, 'the applied stamp follows the bytes the handler took');
});

test('an invalid config drives exactly one reload attempt over five poll intervals', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'mcp-gateway.json');
  fs.writeFileSync(configPath, '{"port":0,"servers":{"svcA":{"command":"node"}}}');

  const ticks = countIntervalTicks(t);
  const appliedRead = readStamped(configPath);
  let appliedStamp = appliedRead.stamp;
  let reloads = 0;
  // Mirrors reloadConfig(): every outcome re-stamps the bytes it read, so the
  // invalid config is recorded as applied and is not re-read every interval.
  const watcher = installConfigWatcher(configPath, () => {
    reloads += 1;
    appliedStamp = readStamped(configPath).stamp;
  }, POLL_MS, () => appliedStamp);
  t.after(() => watcher.stop());

  fs.writeFileSync(configPath, '{ this is not valid json');
  await waitFor(() => reloads === 1, {
    intervalMs: 25,
    timeoutMs: WAIT_MS,
    label: 'the invalid rewrite is reported once',
  });
  const ticksAtReload = ticks.count;
  await waitFor(() => ticks.count >= ticksAtReload + 5, {
    intervalMs: 10,
    timeoutMs: WAIT_MS,
    label: 'five poll intervals elapse after the invalid rewrite',
  });
  assert.equal(reloads, 1, 'no reload loop: the invalid bytes were stamped as applied');
});

test('(ConfigWatcher): a write immediately after start()\'s read is still emitted', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  fs.writeFileSync(configPath, '{"intervals":{"a":1}}');

  const watcher = new ConfigWatcher({ configPath, pollMs: POLL_MS });
  t.after(() => watcher.stop());

  // Same shape as the reproduction: the write happens in the same synchronous
  // turn as start()'s read, i.e. before either watch is armed.
  const originalRead = watcher._readConfig.bind(watcher);
  let firstRead = true;
  watcher._readConfig = () => {
    const config = originalRead();
    if (firstRead) {
      firstRead = false;
      fs.writeFileSync(configPath, '{"intervals":{"a":2},"pad":"x"}');
    }
    return config;
  };

  const emitted = [];
  watcher.on('intervals', (intervals) => emitted.push(intervals));
  watcher.start();
  assert.equal(watcher.getConfig().intervals.a, 1, 'start() applied the first read');

  await waitFor(() => emitted.length >= 1, {
    intervalMs: 25,
    timeoutMs: WAIT_MS,
    label: 'the applied-stamp poll emits the write that landed right after the read',
  });
  assert.deepEqual(emitted[0], { a: 2 });
});

test('(ConfigWatcher): re-entering start() (what _reattach does) compares and emits instead of adopting silently', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  fs.writeFileSync(configPath, '{"intervals":{"a":1}}');

  // fs.watch is deaf for the whole test, so the ONLY path that can report the
  // rewrite is the re-entry comparison — exactly the second window.
  t.mock.method(fs, 'watch', () => deafWatcher());
  const watcher = new ConfigWatcher({ configPath, pollMs: 10_000 }); // poll far away on purpose
  t.after(() => watcher.stop());

  const emitted = [];
  watcher.on('change', (config) => emitted.push(config));
  watcher.start();
  assert.equal(emitted.length, 0);

  fs.writeFileSync(configPath, '{"intervals":{"a":2}}');
  assert.equal(watcher.getConfig().intervals.a, 1, 'the rewrite is not adopted before the re-entry');

  watcher._reattach();
  await waitFor(() => emitted.length >= 1, {
    intervalMs: 25,
    timeoutMs: WAIT_MS,
    label: 'the re-attached watcher compares its applied stamp and emits',
  });
  assert.equal(emitted[0].intervals.a, 2);
  assert.equal(watcher.getConfig().intervals.a, 2);
});

test('An invalid config is read exactly once — no reload loop over five poll intervals', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  fs.writeFileSync(configPath, '{"intervals":{"a":1}}');

  const ticks = countIntervalTicks(t);
  const watcher = new ConfigWatcher({ configPath, pollMs: POLL_MS });
  t.after(() => watcher.stop());

  const originalRead = watcher._readConfig.bind(watcher);
  let reads = 0;
  watcher._readConfig = () => { reads += 1; return originalRead(); };
  const emitted = [];
  watcher.on('change', () => emitted.push(1));

  watcher.start();
  assert.equal(reads, 1, 'start() read the config once');

  fs.writeFileSync(configPath, '{ not json at all');
  await waitFor(() => reads === 2, {
    intervalMs: 25,
    timeoutMs: WAIT_MS,
    label: 'the invalid rewrite is re-read exactly once',
  });
  const ticksAtRead = ticks.count;
  await waitFor(() => ticks.count >= ticksAtRead + 5, {
    intervalMs: 10,
    timeoutMs: WAIT_MS,
    label: 'five poll intervals elapse after the invalid rewrite',
  });
  assert.equal(reads, 2, 'no reload loop: the invalid bytes were stamped as applied');
  assert.equal(emitted.length, 0, 'an invalid config is never emitted');
  assert.equal(watcher.getConfig().intervals.a, 1, 'the previously applied config is kept');
});

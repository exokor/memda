'use strict';

// Devtunnel singleton-by-census. Devtunnel host
// spawns are detached+unref (URL/relay stability) and never torn down on CTM
// shutdown, so restarts across upgrades leave sibling orphans (ppid 1) that a
// pid-only liveness check can't see -- the watchdog reports "not running" and
// spawns yet another host. All process ops here are injected fakes; no real
// devtunnel/ps/kill ever runs.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createManagedTunnelLease } = require('../lib/managed-tunnel-lease');
const { createDevTunnelSingleton } = require('../lib/devtunnel-singleton');

const {
  restoreMicrosoftDevTunnelHost,
  loadManagedTunnelState,
} = require('../lib/microsoft-dev-tunnel-setup');

// Only loaded if present -- absent on the PRE-CHANGE code path (that's the point
// of the red-first test below).
let singleton = {};
try {
  singleton = require('../lib/microsoft-dev-tunnel-setup');
} catch { /* expected: exercised via destructure below regardless */ }
const {
  censusDevTunnelHosts,
  adoptOrReapTunnelHosts,
} = singleton;

function directSingletonFixture(root) {
  const setupDir = (options = {}) => path.join(options.configDir || root, 'microsoft-dev-tunnel');
  const managedStatePath = (options = {}) => path.join(setupDir(options), 'managed-tunnel.json');
  return createDevTunnelSingleton({
    fs,
    path,
    boolFlag: () => true,
    pidIsRunning: () => false,
    setupDir,
    defaultExecFile: async () => ({ stdout: '' }),
    loadManagedTunnelState: (options = {}) => {
      try { return JSON.parse(fs.readFileSync(managedStatePath(options), 'utf8')); } catch { return null; }
    },
    writeManagedTunnelState: (state, options = {}) => {
      fs.mkdirSync(setupDir(options), { recursive: true });
      fs.writeFileSync(managedStatePath(options), JSON.stringify(state));
    },
    managedStatePath,
  });
}

function leaseFixture(probeOwner, fsImpl = fs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-managed-tunnel-lease-'));
  const setupDir = (options = {}) => path.join(options.configDir || root, 'setup');
  const lease = createManagedTunnelLease({ fs: fsImpl, path, setupDir, boolFlag: () => true, probeOwner });
  return { root, setupDir, ...lease };
}

function leaseRecord(pid, at = 0) {
  return { version: 1, nonce: '5e557a60-5e55-4661-8360-f554131aea08', pid, uid: process.getuid(), at };
}

function gateLeaseReadFs(file) {
  let readEntered;
  let releaseRead;
  const entered = new Promise((resolve) => { readEntered = resolve; });
  const blocked = new Promise((resolve) => { releaseRead = resolve; });
  let gated = false;
  const promises = new Proxy(fs.promises, {
    get(target, key) {
      if (key === 'readFile') return async (filename, ...args) => {
        if (!gated && String(filename) === file) {
          gated = true;
          readEntered();
          await blocked;
        }
        return target.readFile(filename, ...args);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { fs: { ...fs, promises }, entered, release: releaseRead };
}

test('managed lease yields during a gated acquisition read before callback admission', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-managed-tunnel-yield-'));
  const setupDir = () => path.join(root, 'setup');
  const file = path.join(setupDir(), 'managed-tunnel.lock');
  const gate = gateLeaseReadFs(file);
  const fixture = createManagedTunnelLease({ fs: gate.fs, path, setupDir, boolFlag: () => true, probeOwner: () => 'alive' });
  let callbackEntered = false;
  const acquisition = fixture.withManagedTunnelLease({}, async () => { callbackEntered = true; });

  try {
    await Promise.resolve();
    assert.equal(callbackEntered, false, 'callback must wait for the acquisition read');
    await gate.entered;
    let scheduledWorkRan = false;
    await new Promise((resolve) => setImmediate(() => { scheduledWorkRan = true; resolve(); }));
    assert.equal(scheduledWorkRan, true, 'unrelated event-loop work progresses while acquisition I/O is gated');
    assert.equal(callbackEntered, false, 'callback remains blocked until the lease read completes');

    gate.release();
    await acquisition;
    assert.equal(callbackEntered, true, 'callback enters after acquisition I/O is released');
  } finally {
    gate.release();
    await Promise.allSettled([acquisition]);
  }
});

function faultInjectFs(stage) {
  let pending = true;
  let published = false;
  let publishedTarget;
  let tempFailures = stage === 'temp-unlink-rollback-fail' ? 2 : 1;
  let targetRollbackFailure = stage === 'temp-unlink-rollback-fail';
  const handles = new Map();
  const fault = () => {
    if (!pending) return false;
    pending = false;
    const err = new Error(`injected ${stage} failure`);
    err.code = 'EIO';
    throw err;
  };
  const promises = new Proxy(fs.promises, {
    get(target, key) {
      if (key === 'open') return async (filename, ...args) => {
        const handle = await target.open(filename, ...args);
        handles.set(handle, String(filename));
        const wrapped = new Proxy(handle, {
          get(fileHandle, method) {
            if (method === 'writeFile') return async (...writeArgs) => {
              if (stage === 'guard-write' && handles.get(handle)?.endsWith('.reclaim') && pending) fault();
              return fileHandle.writeFile(...writeArgs);
            };
            if (method === 'sync') return async (...syncArgs) => {
              if (stage === 'guard-fsync' && handles.get(handle)?.endsWith('.reclaim') && pending) fault();
              return fileHandle.sync(...syncArgs);
            };
            if (method === 'close') return async (...closeArgs) => {
              if (stage === 'guard-close' && handles.get(handle)?.endsWith('.reclaim') && pending) {
                pending = false;
                await fileHandle.close();
                handles.delete(handle);
                const err = new Error('injected guard-close failure');
                err.code = 'EIO';
                throw err;
              }
              try { return await fileHandle.close(...closeArgs); }
              finally { handles.delete(handle); }
            };
            const value = fileHandle[method];
            return typeof value === 'function' ? value.bind(fileHandle) : value;
          },
        });
        return wrapped;
      };
      if (key === 'link') return async (from, to) => {
        const result = await target.link(from, to);
        published = true;
        publishedTarget = to;
        return result;
      };
      if (key === 'unlink') return async (filename) => {
        if (stage.startsWith('temp-unlink') && published && String(filename).endsWith('.tmp') && tempFailures > 0) {
          tempFailures--;
          if (stage === 'temp-unlink-foreign') {
            await target.unlink(publishedTarget);
            await target.writeFile(publishedTarget, JSON.stringify({ ...leaseRecord(process.pid), nonce: '5e559261-5e55-45eb-8860-608a1bd36d80' }));
          }
          const err = new Error(`injected ${stage} failure`);
          err.code = 'EIO';
          throw err;
        }
        if (targetRollbackFailure && filename === publishedTarget) {
          targetRollbackFailure = false;
          const err = new Error('injected rollback failure');
          err.code = 'EIO';
          throw err;
        }
        return target.unlink(filename);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const impl = new Proxy(fs, { get(target, key) { return key === 'promises' ? promises : Reflect.get(target, key, target); } });
  return { fs: impl, activeHandles: () => handles.size };
}

test('managed lease does not steal an arbitrarily old live owner and preserves corrupt or unknown records', async () => {
  let tempCreates = 0;
  const countingFs = new Proxy(fs, {
    get(target, key) {
      if (key === 'promises') return new Proxy(target.promises, {
        get(promises, method) {
          if (method === 'open') return (filename, ...args) => {
            if (String(filename).includes('.managed-tunnel.') && String(filename).endsWith('.tmp')) tempCreates++;
            return promises.open(filename, ...args);
          };
          const value = promises[method];
          return typeof value === 'function' ? value.bind(promises) : value;
        },
      });
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const fixture = leaseFixture(() => 'alive', countingFs);
  const file = path.join(fixture.setupDir(), 'managed-tunnel.lock');
  fs.mkdirSync(fixture.setupDir(), { recursive: true });
  const old = JSON.stringify(leaseRecord(23451, 1));
  fs.writeFileSync(file, old);
  let clock = 10_000_000;
  await assert.rejects(fixture.withManagedTunnelLease({ now: () => clock, lockWaitMs: 50, lockPollMs: 25, sleep: async (ms) => new Promise((resolve) => setImmediate(() => { clock += ms; resolve(); })) }, async () => {}), { code: 'CTM_TUNNEL_LOCK_TIMEOUT' });
  assert.equal(fs.readFileSync(file, 'utf8'), old);
  const corrupt = '{bad json';
  fs.writeFileSync(file, corrupt);
  await assert.rejects(fixture.withManagedTunnelLease({ now: () => clock, lockWaitMs: 25, sleep: async (ms) => new Promise((resolve) => setImmediate(() => { clock += ms; resolve(); })) }, async () => {}), { code: 'CTM_TUNNEL_LOCK_TIMEOUT' });
  assert.equal(fs.readFileSync(file, 'utf8'), corrupt);
  assert.equal(tempCreates, 0, 'contended polls must inspect the target before creating and fsyncing temp files');
});

test('managed lease reclaims only a proved-dead same-user UUID owner and callback rejection releases its own lock', async () => {
  const fixture = leaseFixture((pid) => pid === 23451 ? 'dead' : 'alive');
  const file = path.join(fixture.setupDir(), 'managed-tunnel.lock');
  fs.mkdirSync(fixture.setupDir(), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(leaseRecord(23451, 1)));
  await assert.rejects(fixture.withManagedTunnelLease({}, async () => { throw new Error('callback failure'); }), /callback failure/);
  assert.equal(fs.existsSync(file), false);
});

test('managed lease serializes independent clients and permits valid reentry', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-managed-tunnel-clients-'));
  const setupDir = () => path.join(root, 'setup');
  const options = { lockWaitMs: 1000, lockPollMs: 1, sleep: async () => {} };
  const a = createManagedTunnelLease({ fs, path, setupDir, boolFlag: () => true, probeOwner: () => 'alive' });
  const b = createManagedTunnelLease({ fs, path, setupDir, boolFlag: () => true, probeOwner: () => 'alive' });
  let concurrent = 0; let peak = 0;
  let unlock;
  const held = new Promise((resolve) => { unlock = resolve; });
  const first = a.withManagedTunnelLease(options, async (leased) => {
    concurrent++; peak = Math.max(peak, concurrent);
    await a.withManagedTunnelLease(leased, async () => {});
    await held;
    concurrent--;
  });
  const second = b.withManagedTunnelLease(options, async () => { concurrent++; peak = Math.max(peak, concurrent); concurrent--; });
  unlock();
  await Promise.all([first, second]);
  assert.equal(peak, 1);
});

test('managed lease release preserves a replacement nonce', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-managed-tunnel-release-'));
  const setupDir = () => path.join(root, 'setup');
  const a = createManagedTunnelLease({ fs, path, setupDir, boolFlag: () => true, probeOwner: () => 'alive' });
  await a.withManagedTunnelLease({}, async () => {
    const lock = path.join(setupDir(), 'managed-tunnel.lock');
    const replacement = { ...leaseRecord(process.pid), nonce: '5e559261-5e55-45eb-8860-608a1bd36d80' };
    fs.unlinkSync(lock);
    fs.writeFileSync(lock, JSON.stringify(replacement));
  });
  const lock = path.join(setupDir(), 'managed-tunnel.lock');
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).nonce, '5e559261-5e55-45eb-8860-608a1bd36d80');
});

test('managed lease reentry verifies that its active nonce still owns the lock', async () => {
  const fixture = leaseFixture(() => 'alive');
  let nestedRan = false;
  await fixture.withManagedTunnelLease({}, async (leased) => {
    const lock = path.join(fixture.setupDir(), 'managed-tunnel.lock');
    fs.unlinkSync(lock);
    fs.writeFileSync(lock, JSON.stringify({ ...leaseRecord(process.pid), nonce: '5e559261-5e55-45eb-8860-608a1bd36d80' }));
    await assert.rejects(fixture.withManagedTunnelLease({ ...leased, lockWaitMs: 0 }, async () => { nestedRan = true; }), { code: 'CTM_TUNNEL_LOCK_TIMEOUT' });
  });
  assert.equal(nestedRan, false);
});

test('managed lease reentry reauthorizes after its awaited read before admitting a detached callback', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-managed-tunnel-reentry-await-'));
  const setupDir = () => path.join(root, 'setup');
  const file = path.join(setupDir(), 'managed-tunnel.lock');
  let gateNextRead = false;
  let nestedReadHeldResolve;
  let releaseNestedRead;
  const nestedReadHeld = new Promise((resolve) => { nestedReadHeldResolve = resolve; });
  const nestedReadResultHeld = new Promise((resolve) => { releaseNestedRead = resolve; });
  const gatedPromises = new Proxy(fs.promises, {
    get(target, key) {
      if (key === 'readFile') return async (filename, ...args) => {
        const contents = await target.readFile(filename, ...args);
        if (gateNextRead && String(filename) === file) {
          gateNextRead = false;
          nestedReadHeldResolve();
          await nestedReadResultHeld;
        }
        return contents;
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const gatedFs = new Proxy(fs, { get(target, key) { return key === 'promises' ? gatedPromises : Reflect.get(target, key, target); } });
  const outer = createManagedTunnelLease({ fs: gatedFs, path, setupDir, boolFlag: () => true, probeOwner: () => 'alive' });
  const independent = createManagedTunnelLease({ fs, path, setupDir, boolFlag: () => true, probeOwner: () => 'alive' });
  let nestedCallbackEntries = 0;
  let nestedPromise;
  let secondEnteredResolve;
  let releaseSecond;
  const secondEntered = new Promise((resolve) => { secondEnteredResolve = resolve; });
  const secondHeld = new Promise((resolve) => { releaseSecond = resolve; });
  let outerPromise;
  let secondPromise;

  try {
    outerPromise = outer.withManagedTunnelLease({}, async (leased) => {
      gateNextRead = true;
      nestedPromise = outer.withManagedTunnelLease({ ...leased, lockWaitMs: 0 }, async () => {
        nestedCallbackEntries++;
      }).then(
        (value) => ({ status: 'fulfilled', value }),
        (error) => ({ status: 'rejected', error }),
      );
      await nestedReadHeld;
    });
    await nestedReadHeld;
    await outerPromise;

    secondPromise = independent.withManagedTunnelLease({}, async () => {
      secondEnteredResolve();
      await secondHeld;
    });
    await secondEntered;
    const secondOwnerBytes = fs.readFileSync(file, 'utf8');
    const secondOwnerNonce = JSON.parse(secondOwnerBytes).nonce;

    releaseNestedRead();
    const nestedOutcome = await nestedPromise;
    assert.equal(nestedCallbackEntries, 0, 'a detached nested callback cannot enter after its outer ownership expired');
    assert.equal(nestedOutcome.status, 'rejected');
    assert.equal(nestedOutcome.error?.code, 'CTM_TUNNEL_LOCK_TIMEOUT', 'stale reentry falls through to ordinary bounded acquisition');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).nonce, secondOwnerNonce);
    assert.equal(fs.readFileSync(file, 'utf8'), secondOwnerBytes, 'the independent live owner record remains unchanged');
  } finally {
    releaseNestedRead();
    releaseSecond();
    await Promise.allSettled([outerPromise, nestedPromise, secondPromise].filter(Boolean));
  }
});

test('managed lease token reacquires on another canonical path and after expiration', async () => {
  const fixture = leaseFixture(() => 'alive');
  let stale;
  await fixture.withManagedTunnelLease({}, async (leased) => {
    stale = leased;
    await fixture.withManagedTunnelLease({ ...leased, configDir: path.join(fixture.root, 'elsewhere') }, async () => {
      assert.ok(fs.existsSync(path.join(fixture.root, 'elsewhere', 'setup', 'managed-tunnel.lock')));
    });
  });
  await fixture.withManagedTunnelLease(stale, async () => {
    assert.ok(fs.existsSync(path.join(fixture.root, 'setup', 'managed-tunnel.lock')));
  });
});

test('managed lease preserves owners whose process probe is unknown', async () => {
  const fixture = leaseFixture(() => 'unknown');
  const file = path.join(fixture.setupDir(), 'managed-tunnel.lock');
  fs.mkdirSync(fixture.setupDir(), { recursive: true });
  const bytes = JSON.stringify(leaseRecord(23451, 0));
  fs.writeFileSync(file, bytes);
  let clock = 0;
  await assert.rejects(fixture.withManagedTunnelLease({ now: () => clock, lockWaitMs: 25, sleep: async (ms) => new Promise((resolve) => setImmediate(() => { clock += ms; resolve(); })) }, async () => {}), { code: 'CTM_TUNNEL_LOCK_TIMEOUT' });
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
});

test('managed lease stale-reclaim guard rereads nonce before unlinking a replacement', async () => {
  const fixture = leaseFixture((pid) => pid === 23451 ? 'dead' : 'alive');
  const file = path.join(fixture.setupDir(), 'managed-tunnel.lock');
  fs.mkdirSync(fixture.setupDir(), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(leaseRecord(23451, 0)));
  let replaced = false;
  const guardedPromises = new Proxy(fs.promises, {
    get(target, key) {
      if (key === 'open') return async (filename, ...args) => {
        if (!replaced && String(filename).endsWith('.reclaim')) {
          replaced = true;
          await fs.promises.unlink(file);
          await fs.promises.writeFile(file, JSON.stringify({ ...leaseRecord(process.pid, 0), nonce: '5e559261-5e55-45eb-8860-608a1bd36d80' }));
        }
        return target.open(filename, ...args);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const guardedFs = new Proxy(fs, { get(target, key) { return key === 'promises' ? guardedPromises : Reflect.get(target, key, target); } });
  const guarded = createManagedTunnelLease({ fs: guardedFs, path, setupDir: fixture.setupDir, boolFlag: () => true, probeOwner: (pid) => pid === 23451 ? 'dead' : 'alive' });
  let clock = 0;
  await assert.rejects(guarded.withManagedTunnelLease({ now: () => clock, lockWaitMs: 25, sleep: async (ms) => new Promise((resolve) => setImmediate(() => { clock += ms; resolve(); })) }, async () => {}), { code: 'CTM_TUNNEL_LOCK_TIMEOUT' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).nonce, '5e559261-5e55-45eb-8860-608a1bd36d80');
});

test('two stale reclaimers cannot let the delayed contender erase the replacement owner', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-managed-tunnel-reclaim-race-'));
  const setupDir = () => path.join(root, 'setup');
  const file = path.join(setupDir(), 'managed-tunnel.lock');
  fs.mkdirSync(setupDir(), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(leaseRecord(23451, 0)));
  let enteredSecond;
  let releaseSecond;
  let blockedFirst;
  let releaseFirst;
  const secondEntered = new Promise((resolve) => { enteredSecond = resolve; });
  const holdSecond = new Promise((resolve) => { releaseSecond = resolve; });
  const firstBlocked = new Promise((resolve) => { blockedFirst = resolve; });
  const holdFirstGuard = new Promise((resolve) => { releaseFirst = resolve; });
  let secondPromise;
  let delayedSawReplacement = false;
  const probeOwner = (pid) => pid === 23451 ? 'dead' : 'alive';
  const firstPromises = new Proxy(fs.promises, {
    get(target, key) {
      if (key === 'open') return async (filename, ...args) => {
        if (String(filename).endsWith('.reclaim')) {
          blockedFirst();
          await holdFirstGuard;
        }
        return target.open(filename, ...args);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const firstFs = new Proxy(fs, { get(target, key) { return key === 'promises' ? firstPromises : Reflect.get(target, key, target); } });
  const first = createManagedTunnelLease({ fs: firstFs, path, setupDir, boolFlag: () => true, probeOwner });
  const second = createManagedTunnelLease({ fs, path, setupDir, boolFlag: () => true, probeOwner });
  let firstPromise;
  try {
    // The first contender's budget must not run on the wall clock: it is held at the reclaim
    // guard while the second contender sets up, and on a loaded host that hold alone exceeded
    // 500 ms (CTM_TUNNEL_LOCK_TIMEOUT before the sleep hook below ever ran). A frozen clock keeps
    // the deadline out of the race; the hook still runs on the first poll and gates the retry.
    firstPromise = first.withManagedTunnelLease({ lockWaitMs: 500, now: () => 0, sleep: async () => {
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (current.nonce !== leaseRecord(23451).nonce) delayedSawReplacement = true;
      releaseSecond();
      await secondPromise;
    } }, async () => {});
    await firstBlocked;
    secondPromise = second.withManagedTunnelLease({ lockWaitMs: 500 }, async () => {
      enteredSecond();
      await holdSecond;
    });
    await secondEntered;
    releaseFirst();
    await Promise.all([firstPromise, secondPromise]);
    assert.equal(delayedSawReplacement, true);
    assert.equal(fs.existsSync(file), false, 'both owners released only their own lease after serialized reclaim');
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.allSettled([firstPromise, secondPromise].filter(Boolean));
  }
});

test('a delayed stale reclaimer and a new contender preserve the replacement owner nonce', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-managed-tunnel-reclaim-race-'));
  const setupDir = () => path.join(root, 'setup');
  const file = path.join(setupDir(), 'managed-tunnel.lock');
  fs.mkdirSync(setupDir(), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(leaseRecord(23451, 0)));
  let enterGuard;
  let releaseGuard;
  const guardEntered = new Promise((resolve) => { enterGuard = resolve; });
  const guardHeld = new Promise((resolve) => { releaseGuard = resolve; });
  let delayed = false;
  const delayedPromises = new Proxy(fs.promises, {
    get(target, key) {
      if (key === 'open') return async (filename, ...args) => {
        const handle = await target.open(filename, ...args);
        if (!delayed && String(filename).endsWith('.reclaim')) {
          delayed = true;
          enterGuard();
          await guardHeld;
        }
        return handle;
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const delayedFs = new Proxy(fs, { get(target, key) { return key === 'promises' ? delayedPromises : Reflect.get(target, key, target); } });
  const first = createManagedTunnelLease({ fs: delayedFs, path, setupDir, boolFlag: () => true, probeOwner: (pid) => pid === 23451 ? 'dead' : 'alive' });
  const second = createManagedTunnelLease({ fs, path, setupDir, boolFlag: () => true, probeOwner: () => 'alive' });
  const firstPromise = first.withManagedTunnelLease({ lockWaitMs: 0 }, async () => {});
  try {
    await guardEntered;
    const replacement = { ...leaseRecord(process.pid, 0), nonce: '5e559261-5e55-45eb-8860-608a1bd36d80' };
    const replacementBytes = JSON.stringify(replacement);
    await fs.promises.unlink(file);
    await fs.promises.writeFile(file, replacementBytes);
    await assert.rejects(second.withManagedTunnelLease({ lockWaitMs: 0 }, async () => {}), { code: 'CTM_TUNNEL_LOCK_TIMEOUT' });
    assert.equal(fs.readFileSync(file, 'utf8'), replacementBytes, 'a new contender cannot remove the replacement owner');

    releaseGuard();
    await assert.rejects(firstPromise, { code: 'CTM_TUNNEL_LOCK_TIMEOUT' });
    assert.equal(fs.readFileSync(file, 'utf8'), replacementBytes, 'the delayed old reclaimer rereads and preserves the replacement nonce');
  } finally {
    releaseGuard();
    await Promise.allSettled([firstPromise]);
  }
});

test('handled reclaim-guard publication faults remove only the owned guard and permit a later reclaim', async (t) => {
  for (const stage of ['guard-write', 'guard-fsync', 'guard-close']) {
    await t.test(stage, async () => {
      const faultFs = faultInjectFs(stage);
      const fixture = leaseFixture((pid) => pid === 23451 ? 'dead' : 'alive', faultFs.fs);
      const file = path.join(fixture.setupDir(), 'managed-tunnel.lock');
      const stateFile = path.join(fixture.root, 'managed-tunnel.json');
      const stateBytes = JSON.stringify({ tunnel_id: 'saved-id', origin: 'https://saved.example.test' });
      fs.writeFileSync(stateFile, stateBytes);
      fs.mkdirSync(fixture.setupDir(), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(leaseRecord(23451)));
      const guard = `${file}.${leaseRecord(23451).nonce}.reclaim`;
      await assert.rejects(fixture.withManagedTunnelLease({}, async () => fs.writeFileSync(stateFile, 'changed')), { code: 'EIO' });
      assert.equal(faultFs.activeHandles(), 0);
      assert.equal(fs.existsSync(guard), false, 'a handled publication error must clean its own guard');
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 23451, 'failed reclaim leaves the observed lease unchanged');
      assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBytes, 'failed admission leaves managed state unchanged');
      await fixture.withManagedTunnelLease({}, async () => {});
      assert.equal(faultFs.activeHandles(), 0);
      assert.equal(fs.existsSync(guard), false);
      assert.equal(fs.existsSync(file), false, 'a later healthy call can reclaim and release');
    });
  }
});

test('post-link temp cleanup fault rolls back its owned lease and permits healthy reacquisition', async () => {
  const faultFs = faultInjectFs('temp-unlink');
  const fixture = leaseFixture(() => 'alive', faultFs.fs);
  const file = path.join(fixture.setupDir(), 'managed-tunnel.lock');
  const stateFile = path.join(fixture.root, 'managed-tunnel.json');
  const stateBytes = JSON.stringify({ tunnel_id: 'saved-id', origin: 'https://saved.example.test' });
  fs.writeFileSync(stateFile, stateBytes);
  let firstCallback = false;
  await assert.rejects(fixture.withManagedTunnelLease({}, async () => {
    firstCallback = true;
    fs.writeFileSync(stateFile, 'changed');
  }), { code: 'EIO' });
  assert.equal(firstCallback, false);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBytes);
  assert.equal(faultFs.activeHandles(), 0);
  assert.equal(fs.existsSync(file), false, 'post-link failure must not strand the published live lease');
  assert.deepEqual(fs.readdirSync(fixture.setupDir()).filter((name) => name.endsWith('.tmp')), []);
  let retried = false;
  await fixture.withManagedTunnelLease({}, async () => { retried = true; });
  assert.equal(retried, true);
  assert.equal(faultFs.activeHandles(), 0);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBytes);
});

test('temp cleanup and target rollback faults retain only the verified owned lease through release', async () => {
  const faultFs = faultInjectFs('temp-unlink-rollback-fail');
  const fixture = leaseFixture(() => 'alive', faultFs.fs);
  const file = path.join(fixture.setupDir(), 'managed-tunnel.lock');
  let callbackRan = false;
  await fixture.withManagedTunnelLease({}, async () => {
    callbackRan = true;
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(record.version, 1);
    const lockInode = fs.statSync(file);
    const temp = fs.readdirSync(fixture.setupDir()).find((name) => name.endsWith('.tmp'));
    assert.ok(temp, 'failed rollback keeps the owned temp link until release');
    const tempInode = fs.statSync(path.join(fixture.setupDir(), temp));
    assert.equal(tempInode.dev, lockInode.dev);
    assert.equal(tempInode.ino, lockInode.ino);
    assert.equal(faultFs.activeHandles(), 0);
  });
  assert.equal(callbackRan, true, 'the still-owned complete target remains a valid lease');
  assert.equal(fs.existsSync(file), false, 'final release removes its matching nonce and inode');
  assert.deepEqual(fs.readdirSync(fixture.setupDir()).filter((name) => name.endsWith('.tmp')), [], 'final release removes only the retained temp inode');
  let retried = false;
  await fixture.withManagedTunnelLease({}, async () => { retried = true; });
  assert.equal(retried, true, 'healthy admission succeeds after the one-shot I/O faults clear');
  assert.equal(faultFs.activeHandles(), 0);
});

test('foreign target replacement during temp cleanup is preserved and callback is not admitted', async () => {
  const faultFs = faultInjectFs('temp-unlink-foreign');
  const fixture = leaseFixture(() => 'alive', faultFs.fs);
  const file = path.join(fixture.setupDir(), 'managed-tunnel.lock');
  const foreign = { ...leaseRecord(process.pid), nonce: '5e559261-5e55-45eb-8860-608a1bd36d80' };
  const foreignBytes = JSON.stringify(foreign);
  let callbackRan = false;
  await assert.rejects(fixture.withManagedTunnelLease({}, async () => { callbackRan = true; }), { code: 'EIO' });
  assert.equal(callbackRan, false, 'a replacement target without the acquired inode is not lease authority');
  assert.equal(fs.readFileSync(file, 'utf8'), foreignBytes);
  assert.deepEqual(fs.readdirSync(fixture.setupDir()).filter((name) => name.endsWith('.tmp')), [], 'the failed caller removes its own temp inode');
  assert.equal(faultFs.activeHandles(), 0);
});

test('invalid lease wait and poll options reject instead of disabling the bounded wait', async () => {
  const fixture = leaseFixture(() => 'alive');
  for (const options of [{ lockWaitMs: NaN }, { lockWaitMs: Infinity }, { lockWaitMs: -1 }, { lockPollMs: NaN }, { lockPollMs: Infinity }, { lockPollMs: 0 }]) {
    await assert.rejects(fixture.withManagedTunnelLease(options, async () => {}), { code: 'CTM_TUNNEL_LOCK_OPTIONS' });
  }
  const file = path.join(fixture.setupDir(), 'managed-tunnel.lock');
  fs.mkdirSync(fixture.setupDir(), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(leaseRecord(23451)));
  let clock = 0;
  const polls = [];
  await assert.rejects(fixture.withManagedTunnelLease({ now: () => clock, lockWaitMs: 30, lockPollMs: 100, sleep: async (ms) => {
    polls.push(ms);
    clock += ms;
  } }, async () => {}), { code: 'CTM_TUNNEL_LOCK_TIMEOUT' });
  assert.deepEqual(polls, [30], 'each poll is capped by the remaining wait budget');
});

// Representative matching process rows rendered in `ps -o pid=,ppid=,etime=,command=`
// column order. They exercise parsing and ambiguity handling; etime is not
// evidence authorizing selection or cleanup.
const REAL_ORPHAN_LINES = [
  { pid: 2772, etime: '1-08:11:02' },
  { pid: 63930, etime: '00:04:17' },
  { pid: 73778, etime: '1-06:23:45' },
  { pid: 90335, etime: '1-07:02:19' },
  { pid: 59947, etime: '1-06:59:58' },
];
const TUNNEL_ID = 'ctm-39de35250c49';

function psAxoLine({ pid, ppid = 1, etime, tunnelId = TUNNEL_ID }) {
  return ` ${pid} ${ppid} ${etime} devtunnel host ${tunnelId} --host-header unchanged --origin-header unchanged`;
}

function orphanCensusStdout(extra = []) {
  return [...REAL_ORPHAN_LINES, ...extra].map((entry) => psAxoLine(entry)).join('\n') + '\n';
}

// The census is two calls -- `pgrep -f 'devtunnel host'` names the
// candidate pids, then `ps -o pid=,ppid=,etime=,command= -p <pids>` renders
// exactly those rows. Both exit-status contracts are real: pgrep reports "no
// process matched" as exit 1 with empty stdout, and macOS ps exits 1 with empty
// stdout when none of the `-p` pids exist. Anything else (devtunnel CLI, the
// singular `ps -p <pid>` liveness probe) is delegated to `fallback` so callers
// that answer both keep working unchanged.
function censusExec(rowsText, fallback) {
  const lines = String(rowsText || '').split('\n').filter((line) => line.trim());
  const candidates = lines.filter((line) => line.includes('devtunnel host'));
  const pidOf = (line) => line.trim().split(/\s+/)[0];
  return async (file, args) => {
    if (file === 'pgrep') {
      if (!candidates.length) throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' });
      return { stdout: `${candidates.map(pidOf).join('\n')}\n`, stderr: '' };
    }
    if (file === 'ps' && args[0] === '-o') {
      const wanted = String(args[3] || '').split(',');
      const selected = lines.filter((line) => wanted.includes(pidOf(line)));
      if (!selected.length) throw Object.assign(new Error('ps: no matching processes'), { code: 1, stdout: '' });
      return { stdout: `${selected.join('\n')}\n`, stderr: '' };
    }
    if (fallback) return fallback(file, args);
    return { stdout: '', stderr: '' };
  };
}

function writeManagedState(tmp, overrides = {}) {
  const setupDir = path.join(tmp, 'microsoft-dev-tunnel');
  fs.mkdirSync(setupDir, { recursive: true });
  const state = {
    version: 1,
    pid: 1, // "tracked" pid the state file remembers -- long dead / never matches census
    tunnel_id: TUNNEL_ID,
    desired_running: true,
    origin: `https://${TUNNEL_ID}-3456.usw2.devtunnels.ms`,
    mobile_url: `https://${TUNNEL_ID}-3456.usw2.devtunnels.ms/m/`,
    inspect_url: `https://${TUNNEL_ID}-3456-inspect.usw2.devtunnels.ms/`,
    started_at: new Date().toISOString(),
    ...overrides,
  };
  fs.writeFileSync(path.join(setupDir, 'managed-tunnel.json'), JSON.stringify(state));
  return state;
}

test('restore refuses matching hosts without tracked process proof and preserves saved tunnel state', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-singleton-adopt-test-'));
  const saved = writeManagedState(tmp);
  const before = fs.readFileSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'), 'utf8');

  let spawnCalled = false;
  const signals = [];
  const execFile = censusExec(
    orphanCensusStdout([{ pid: 2002, etime: '00:00:01', command: `/untrusted/bin/devtunnel host ${TUNNEL_ID}` }]),
    async (file, args) => {
      if (file === 'ps') return { stdout: '', stderr: '' }; // singular `ps -p <pid>` liveness probe: tracked pid 1 is not our host
      if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
      return { stdout: '', stderr: '' };
    },
  );
  const spawn = () => {
    spawnCalled = true;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 999999; // a NEW sibling -- the bug this module fixes
    process.nextTick(() => {
      child.stdout.emit('data', `Connect via browser: https://${TUNNEL_ID}-3456.usw2.devtunnels.ms\n`);
    });
    return child;
  };

  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
    kill: (...args) => signals.push(args),
    wait: async () => {},
    isAlive: () => false,
  });

  assert.equal(spawnCalled, false);
  assert.equal(result.error_code, 'devtunnel_connector_unknown');
  assert.deepEqual(signals, []);
  const state = loadManagedTunnelState({ configDir: tmp });
  assert.equal(state.pid, saved.pid);
  assert.equal(state.tunnel_id, saved.tunnel_id);
  assert.equal(state.origin, saved.origin);
  assert.equal(fs.readFileSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'), 'utf8'), before);
});

test('census asks pgrep for candidate pids then ps for exactly those rows, matching by tunnel id', async () => {
  const calls = [];
  const rows = orphanCensusStdout([
    { pid: 11111, etime: '00:00:05', tunnelId: 'ctm-otherbundle999' },
  ]);
  const census = censusExec(rows);
  const execFile = async (file, args) => {
    calls.push([file, args]);
    return census(file, args);
  };
  const hosts = await censusDevTunnelHosts(TUNNEL_ID, { execFile });
  assert.deepEqual(calls, [
    ['pgrep', ['-f', 'devtunnel host']],
    ['ps', ['-o', 'pid=,ppid=,etime=,command=', '-p', [...REAL_ORPHAN_LINES.map((entry) => entry.pid), 11111].join(',')]],
  ]);
  assert.equal(hosts.length, REAL_ORPHAN_LINES.length);
  assert.ok(!hosts.some((h) => h.pid === 11111), 'a different tunnel id must be excluded');
  for (const entry of REAL_ORPHAN_LINES) {
    const hit = hosts.find((h) => h.pid === entry.pid);
    assert.ok(hit, `pid ${entry.pid} must be present`);
    assert.equal(hit.ppid, 1);
    assert.ok(Number.isFinite(hit.etimeSeconds) && hit.etimeSeconds > 0);
  }
});

test('census marks the state-tracked pid as tracked when present among live hits', async () => {
  const execFile = censusExec(orphanCensusStdout());
  const hosts = await censusDevTunnelHosts(TUNNEL_ID, { execFile, trackedPid: 73778 });
  const tracked = hosts.filter((h) => h.tracked);
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0].pid, 73778);
});

test('census matches exact devtunnel argv tokens, including only valid cluster suffixes', async () => {
  const rows = [
    `51001 1 00:00:05 devtunnel host ${TUNNEL_ID}`,
    `51002 1 00:00:05 /opt/homebrew/bin/devtunnel host ${TUNNEL_ID}.blue-2`,
    `51003 1 00:00:05 devtunnel host prefix-${TUNNEL_ID}`,
    `51004 1 00:00:05 echo devtunnel host ${TUNNEL_ID}`,
    `51005 1 00:00:05 sh -c 'devtunnel host ${TUNNEL_ID}'`,
    `51006 1 00:00:05 devtunnel host ${TUNNEL_ID}-extra`,
    `51007 1 00:00:05 devtunnel host ${TUNNEL_ID}.bad_cluster`,
  ].join('\n');
  const hosts = await censusDevTunnelHosts(TUNNEL_ID, { execFile: censusExec(rows) });
  assert.deepEqual(hosts.map((host) => host.pid), [51001, 51002]);
});

test('failed ps census is a static unknown error, not a proved-empty result', async () => {
  await assert.rejects(censusDevTunnelHosts(TUNNEL_ID, {
    execFile: async (file) => {
      if (file === 'pgrep') return { stdout: '51001\n', stderr: '' };
      throw new Error('private ps failure text'); // a real ps rejection that is not `exit 1, empty stdout`
    },
  }), (err) => {
    assert.equal(err.code, 'CTM_TUNNEL_CENSUS_UNKNOWN');
    assert.doesNotMatch(err.message, /private ps failure text/);
    return true;
  });
  assert.deepEqual(await censusDevTunnelHosts(TUNNEL_ID, {
    execFile: censusExec('51008 1 00:00:05 node unrelated.js\n'),
  }), []);
});

test('nonempty malformed census rows and invalid numeric fields fail unknown; valid unrelated commands are ignored', async () => {
  for (const stdout of [
    'malformed process row\n',
    `0 1 00:00:05 devtunnel host ${TUNNEL_ID}\n`,
    `51001 nope 00:00:05 devtunnel host ${TUNNEL_ID}\n`,
    `51001 1 not-time devtunnel host ${TUNNEL_ID}\n`,
  ]) {
    // Rows that do not name `devtunnel host` would never be returned by pgrep;
    // a pgrep that claims a pid and a ps that renders this text is how such a
    // row reaches the parser, which must still fail closed on it.
    await assert.rejects(censusDevTunnelHosts(TUNNEL_ID, {
      execFile: async (file, args) => {
        if (file === 'pgrep') return { stdout: '51001\n', stderr: '' };
        assert.equal(file, 'ps');
        assert.equal(args[0], '-o');
        return { stdout };
      },
    }), { code: 'CTM_TUNNEL_CENSUS_UNKNOWN' });
  }
  assert.deepEqual(await censusDevTunnelHosts(TUNNEL_ID, {
    execFile: censusExec('51008 1 00:00:05 node unrelated.js\n'),
  }), []);
});

test('pgrep exit 1 with empty stdout is a proved-empty census, not a failure', async () => {
  const execFile = async () => { throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '' }); };
  assert.deepEqual(await censusDevTunnelHosts(TUNNEL_ID, { execFile }), []);
  // Exit 1 is only "no match" while stdout is empty: any pid text alongside it
  // means pgrep answered through a path this parser cannot trust.
  const contradictory = async () => { throw Object.assign(new Error('pgrep: no process matched'), { code: 1, stdout: '51001\n' }); };
  await assert.rejects(censusDevTunnelHosts(TUNNEL_ID, { execFile: contradictory }), {
    code: 'CTM_TUNNEL_CENSUS_UNKNOWN',
  });
});

test('pgrep exit 2 is unknown, never a proved-empty census', async () => {
  const execFile = async () => { throw Object.assign(new Error('usage: pgrep'), { code: 2, stdout: '' }); };
  await assert.rejects(censusDevTunnelHosts(TUNNEL_ID, { execFile }), {
    code: 'CTM_TUNNEL_CENSUS_UNKNOWN',
  });
});

test('a non-numeric pgrep line is unknown and never reaches ps', async () => {
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    return { stdout: '51001\nnot-a-pid\n', stderr: '' };
  };
  await assert.rejects(censusDevTunnelHosts(TUNNEL_ID, { execFile }), {
    code: 'CTM_TUNNEL_CENSUS_UNKNOWN',
  });
  assert.deepEqual(calls, [['pgrep', ['-f', 'devtunnel host']]], 'an untrusted pid list must not be handed to ps');
});

test('ps exit 1 with empty stdout (candidates exited) is a proved-empty census', async () => {
  const execFile = async (file) => {
    if (file === 'pgrep') return { stdout: '51001\n', stderr: '' };
    throw Object.assign(new Error('ps: no matching processes'), { code: 1, stdout: '' });
  };
  assert.deepEqual(await censusDevTunnelHosts(TUNNEL_ID, { execFile }), []);
});

test('any other ps rejection is unknown and does not leak its text', async () => {
  const execFile = async (file) => {
    if (file === 'pgrep') return { stdout: '51001\n', stderr: '' };
    throw new Error('private ps failure text');
  };
  await assert.rejects(censusDevTunnelHosts(TUNNEL_ID, { execFile }), (err) => {
    assert.equal(err.code, 'CTM_TUNNEL_CENSUS_UNKNOWN');
    assert.doesNotMatch(err.message, /private ps failure text/);
    return true;
  });
});

test('multiple matching hosts fail closed before any state write or signal', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-singleton-reap-test-'));
  const state = writeManagedState(tmp, { pid: 999999 }); // tracked pid is not among the live census hits
  const execFile = censusExec(`${psAxoLine({ pid: state.pid, etime: '02:00:00' })}\n2002 1 00:00:01 /untrusted/bin/devtunnel host ${TUNNEL_ID}\n`);
  const events = [];
  const kill = (target, signal) => {
    events.push([target, signal]);
  };
  const before = fs.readFileSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'), 'utf8');
  await assert.rejects(adoptOrReapTunnelHosts(state, { configDir: tmp, execFile, kill }), { code: 'CTM_TUNNEL_CENSUS_UNKNOWN' });
  assert.deepEqual(events, []);
  assert.equal(fs.readFileSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'), 'utf8'), before);
});

test('a sole untracked matching host fails closed without promoting the saved PID', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-singleton-untracked-test-'));
  const state = writeManagedState(tmp, { pid: 1001 });
  const before = fs.readFileSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'), 'utf8');
  const signals = [];
  const execFile = censusExec(`2002 1 00:00:01 /untrusted/bin/devtunnel host ${TUNNEL_ID}\n`);

  await assert.rejects(adoptOrReapTunnelHosts(state, {
    configDir: tmp,
    execFile,
    kill: (...args) => signals.push(args),
  }), { code: 'CTM_TUNNEL_CENSUS_UNKNOWN' });
  assert.deepEqual(signals, []);
  assert.equal(fs.readFileSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'), 'utf8'), before);
  assert.equal(loadManagedTunnelState({ configDir: tmp }).pid, 1001);
});

test('preflight, maybe-adopt, and adopt reject malformed saved PID/origin tuples without effects', async () => {
  const malformedTuples = [
    { label: 'object origin', origin: { href: `https://${TUNNEL_ID}-3456.usw2.devtunnels.ms` }, pid: 1001, censusPid: 1001 },
    { label: 'numeric origin', origin: 123, pid: 1001, censusPid: 1001 },
    { label: 'blank origin', origin: '  ', pid: 1001, censusPid: 1001 },
    { label: 'control-character origin', origin: `https://${TUNNEL_ID}-3456.usw2.devtunnels.ms\u0000`, pid: 1001, censusPid: 1001 },
    { label: 'boolean PID', origin: `https://${TUNNEL_ID}-3456.usw2.devtunnels.ms`, pid: true, censusPid: 1 },
    { label: 'whitespace PID string', origin: `https://${TUNNEL_ID}-3456.usw2.devtunnels.ms`, pid: ' 1001 ', censusPid: 1001 },
    { label: 'scientific PID string', origin: `https://${TUNNEL_ID}-3456.usw2.devtunnels.ms`, pid: '1.001e3', censusPid: 1001 },
  ];
  const methods = [
    ['preflight', (instance, state, options) => instance.preflightDevTunnelHostCensus(TUNNEL_ID, state, options)],
    ['maybe-adopt', (instance, _state, options) => instance.maybeAdoptDevTunnelHost(TUNNEL_ID, options)],
    ['adopt', (instance, state, options) => instance.adoptOrReapTunnelHosts(state, options)],
  ];

  for (const malformed of malformedTuples) {
    for (const [methodName, invoke] of methods) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-malformed-tuple-'));
      const instance = directSingletonFixture(tmp);
      const state = writeManagedState(tmp, { pid: malformed.pid, origin: malformed.origin });
      const statePath = path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json');
      const before = fs.readFileSync(statePath, 'utf8');
      const signals = [];
      const options = {
        configDir: tmp,
        execFile: censusExec(psAxoLine({ pid: malformed.censusPid, etime: '00:00:01' })),
        kill: (...args) => signals.push(args),
      };

      await assert.rejects(invoke(instance, state, options), { code: 'CTM_TUNNEL_CENSUS_UNKNOWN' }, `${methodName} should reject ${malformed.label}`);
      assert.deepEqual(signals, [], `${methodName} should not signal for ${malformed.label}`);
      assert.equal(fs.readFileSync(statePath, 'utf8'), before, `${methodName} should preserve ${malformed.label}`);
      assert.ok(!fs.existsSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.lock')), `${methodName} should release its lease for ${malformed.label}`);
    }
  }
});

test('concurrent ambiguous census calls both refuse, preserve state, and release the lock', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-singleton-concurrent-test-'));
  const state = writeManagedState(tmp);
  const execFile = censusExec(orphanCensusStdout());
  const signals = [];
  const kill = (...args) => signals.push(args);
  const opts = { configDir: tmp, execFile, kill, lockPollMs: 1, sleep: async () => new Promise((resolve) => setImmediate(resolve)) };

  const [a, b] = await Promise.allSettled([
    adoptOrReapTunnelHosts(state, opts),
    adoptOrReapTunnelHosts(state, opts),
  ]);

  assert.equal(a.status, 'rejected');
  assert.equal(b.status, 'rejected');
  assert.equal(a.reason.code, 'CTM_TUNNEL_CENSUS_UNKNOWN');
  assert.equal(b.reason.code, 'CTM_TUNNEL_CENSUS_UNKNOWN');
  assert.deepEqual(signals, []);
  const onDisk = loadManagedTunnelState({ configDir: tmp });
  assert.equal(onDisk.pid, state.pid);
  assert.equal(onDisk.origin, state.origin);
  assert.ok(!fs.existsSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.lock')));
});

test('ambiguous census abuse loop: all sequential and overlapping calls refuse without state change or lock leaks', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-singleton-abuse-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const state = writeManagedState(tmp);
  const execFile = censusExec(orphanCensusStdout());
  const signals = [];
  const kill = (...args) => signals.push(args);
  const opts = {
    configDir: tmp,
    execFile,
    kill,
    lockPollMs: 1,
    now: () => 0,
    sleep: async () => new Promise((resolve) => setImmediate(resolve)),
  };

  const results = [];
  for (let i = 0; i < 25; i++) {
    results.push(...await Promise.allSettled([adoptOrReapTunnelHosts(state, opts)]));
  }
  const overlapping = await Promise.allSettled(Array.from({ length: 25 }, () => adoptOrReapTunnelHosts(state, opts)));
  results.push(...overlapping);

  assert.equal(results.length, 50);
  for (const r of results) assert.equal(r.status, 'rejected');
  assert.ok(results.every((r) => r.reason.code === 'CTM_TUNNEL_CENSUS_UNKNOWN'));
  assert.deepEqual(signals, []);
  const raw = fs.readFileSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'), 'utf8');
  assert.equal(raw, JSON.stringify(state));
  assert.ok(!fs.existsSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.lock')), 'lock must be released after every call');
});

test('adoption path never calls spawn or re-hosts', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-singleton-nospawn-test-'));
  const state = writeManagedState(tmp);
  let spawnCalled = false;
  const execFile = censusExec(psAxoLine({ pid: state.pid, etime: '00:01:00' }), async (file, args) => {
    if (file === 'ps') return { stdout: '', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  });
  const spawn = () => { spawnCalled = true; throw new Error('spawn must not be called on the adoption path'); };

  const result = await restoreMicrosoftDevTunnelHost({
    configDir: tmp,
    port: 3456,
    execFile,
    spawn,
    kill: () => {}, // HARD RULE: never a real process op in tests -- fake the reap signal
    wait: async () => {},
    isAlive: () => false,
  });

  assert.equal(spawnCalled, false);
  assert.equal(result.ok, true);
});

test('flag CTM_DEVTUNNEL_SINGLETON=0 bypasses all new logic; census is not even executed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-singleton-flagoff-test-'));
  const state = writeManagedState(tmp);
  let censusExecuted = false;
  const execFile = async (file, args) => {
    if (file === 'pgrep' || (file === 'ps' && args[0] === '-o')) censusExecuted = true;
    return { stdout: '', stderr: '' };
  };

  const previousEnv = process.env.CTM_DEVTUNNEL_SINGLETON;
  process.env.CTM_DEVTUNNEL_SINGLETON = '0';
  try {
    const result = await adoptOrReapTunnelHosts(state, { configDir: tmp, execFile });
    assert.equal(result.bypassed, true);
    assert.equal(censusExecuted, false, 'census must not run when the flag is off');
  } finally {
    if (previousEnv === undefined) delete process.env.CTM_DEVTUNNEL_SINGLETON;
    else process.env.CTM_DEVTUNNEL_SINGLETON = previousEnv;
  }
});

test('flag CTM_DEVTUNNEL_SINGLETON=0 restores today\'s spawn-a-sibling behavior on restore', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-singleton-flagoff-restore-test-'));
  const state = writeManagedState(tmp);
  let spawnCalled = false;
  const execFile = censusExec(psAxoLine({ pid: state.pid, etime: '00:01:00' }), async (file, args) => {
    if (file === 'ps') return { stdout: '', stderr: '' };
    if (args[0] === 'user' && args[1] === 'show') return { stdout: 'Logged in as owner@example.com\n', stderr: '' };
    return { stdout: '', stderr: '' };
  });
  const spawn = () => {
    spawnCalled = true;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 888888;
    process.nextTick(() => {
      child.stdout.emit('data', `Connect via browser: https://${TUNNEL_ID}-3456.usw2.devtunnels.ms\n`);
    });
    return child;
  };

  const previousEnv = process.env.CTM_DEVTUNNEL_SINGLETON;
  process.env.CTM_DEVTUNNEL_SINGLETON = '0';
  try {
    const result = await restoreMicrosoftDevTunnelHost({
      configDir: tmp,
      port: 3456,
      execFile,
      spawn,
    });
    assert.equal(spawnCalled, true, 'flag off must restore legacy behavior exactly, including the sibling-spawn bug');
    assert.equal(result.ok, true);
    assert.equal(result.managed_tunnel.pid, 888888);
  } finally {
    if (previousEnv === undefined) delete process.env.CTM_DEVTUNNEL_SINGLETON;
    else process.env.CTM_DEVTUNNEL_SINGLETON = previousEnv;
  }
});

test('single matching saved host keeps the compatibility reuse result without mutation or signals', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-devtunnel-singleton-sweep-test-'));
  const state = writeManagedState(tmp, { pid: 59947 });
  const before = fs.readFileSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'), 'utf8');
  const execFile = censusExec(psAxoLine({ pid: 59947, etime: '00:01:00' }));
  const killed = [];
  const kill = (target, signal) => { killed.push([target, signal]); };
  const result = await adoptOrReapTunnelHosts(state, {
    configDir: tmp, execFile, kill, isAlive: () => false, wait: async () => {},
  });
  assert.equal(result.bypassed, false);
  assert.equal(result.spawnNeeded, false);
  assert.equal(result.adoptedPid, 59947);
  assert.deepEqual(result.reaped, []);
  assert.deepEqual(killed, []);
  assert.equal(fs.readFileSync(path.join(tmp, 'microsoft-dev-tunnel', 'managed-tunnel.json'), 'utf8'), before);
});

'use strict';

// The Memda Chrome launchers must stop the browser they started
// gracefully and remove their throwaway profile directory only AFTER it exits. Pure unit tests —
// the child process, the filesystem and the clock are all injected fakes, so no browser and no real
// process is launched (the real-process counterparts live in tests-integration/).

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { _autoChromeUsable, _openCdpPipe } = require('../tools/chrome-capability');

function jumpingClock(step = 1e9) {
  let t = 0;
  return () => { t += step; return t; };
}

test('_autoChromeUsable: the probe browser is SIGTERM’d and waited on before the profile dir is removed', async () => {
  const events = [];
  const child = { pid: 111, on() {} };
  const fsDep = {
    mkdtempSync: () => '/fake/probe-profile',
    statSync: () => { throw new Error('ENOENT: artifact not written'); },
    rmSync: (target) => { events.push(['rm', target]); },
  };
  const usable = await _autoChromeUsable('/fake/chrome-probe-a', {
    timeoutMs: 0,
    spawnFn: () => child,
    fsDep,
    stopDeps: {
      signalTree: async (_pid, signal) => { events.push(['signal', signal]); return { ok: true }; },
      isAlive: () => false, // the probe child exits on the first liveness check
      sleep: async () => {},
      now: jumpingClock(),
    },
  });
  assert.equal(usable, false, 'no artifact was written, so the probe reports unusable');
  assert.deepEqual(events, [
    ['signal', 'SIGTERM'],
    ['rm', '/fake/probe-profile'],
  ]);
});

test('_autoChromeUsable: a probe browser still alive after the grace is SIGKILLed, then the dir is removed', async () => {
  const events = [];
  const child = { pid: 112, on() {} };
  const fsDep = {
    mkdtempSync: () => '/fake/probe-profile-2',
    statSync: () => { throw new Error('ENOENT: artifact not written'); },
    rmSync: (target) => { events.push(['rm', target]); },
  };
  await _autoChromeUsable('/fake/chrome-probe-b', {
    timeoutMs: 0,
    spawnFn: () => child,
    fsDep,
    stopDeps: {
      signalTree: async (_pid, signal) => { events.push(['signal', signal]); return { ok: true }; },
      isAlive: () => true,
      sleep: async () => {},
      now: jumpingClock(1000),
      graceMs: 3000,
    },
  });
  assert.deepEqual(events, [
    ['signal', 'SIGTERM'],
    ['signal', 'SIGKILL'],
    ['rm', '/fake/probe-profile-2'],
  ]);
});

function fakeStream() {
  const stream = new EventEmitter();
  stream.frames = [];
  stream.write = (chunk, cb) => {
    stream.frames.push(String(chunk));
    if (typeof cb === 'function') cb();
    return true;
  };
  return stream;
}

function fakeProc(pid) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdio = [null, null, null, fakeStream(), fakeStream()];
  proc.kill = (signal) => { proc.killedWith = signal; proc.exitCode = 0; proc.emit('exit', 0, null); return true; };
  return proc;
}

test('_openCdpPipe.close(): asks Chrome to close over the pipe, waits for exit, then removes the profile dir', async () => {
  const proc = fakeProc(222);
  const events = [];
  const fsDep = {
    mkdtempSync: () => '/fake/cdp-profile',
    rmSync: (target) => { events.push(['rm', target]); },
  };
  const cdp = _openCdpPipe('/fake/chrome-cdp', [], {
    spawnFn: () => proc,
    fsDep,
    stopDeps: {
      // "Chrome exits as soon as it is asked to": the exit event also clears the pipe-target poll.
      isAlive: () => { proc.exitCode = 0; proc.emit('exit', 0, null); return false; },
      sleep: async () => {},
      now: jumpingClock(),
    },
  });
  await cdp.close();
  const frames = proc.stdio[3].frames.join('');
  assert.match(frames, /"method":"Browser\.close"/, 'Browser.close was written over the CDP pipe');
  assert.equal(proc.killedWith, undefined, 'a graceful Browser.close needs no signal');
  assert.deepEqual(events, [['rm', '/fake/cdp-profile']]);
});

test('_openCdpPipe.close(): a browser that ignores Browser.close is SIGKILLed by pid, then the dir is removed', async () => {
  const proc = fakeProc(223);
  const events = [];
  const fsDep = {
    mkdtempSync: () => '/fake/cdp-profile-2',
    rmSync: (target) => { events.push(['rm', target]); },
  };
  const cdp = _openCdpPipe('/fake/chrome-cdp-2', [], {
    spawnFn: () => proc,
    fsDep,
    stopDeps: {
      // Never exits on its own; the helper must escalate. Emitting 'exit' clears the poll timer.
      isAlive: () => true,
      sleep: async () => {},
      now: jumpingClock(1000),
      graceMs: 3000,
    },
  });
  proc.once('exit', () => {});
  await cdp.close();
  assert.equal(proc.killedWith, 'SIGKILL');
  assert.deepEqual(events, [['rm', '/fake/cdp-profile-2']]);
});

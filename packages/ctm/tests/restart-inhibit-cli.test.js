'use strict';

// tools/restart-inhibit.js.
// Drives main(argv, deps) IN-PROCESS with an injected spawn/env/stdout/stderr/process/timers, so this
// stays a unit-tier file (tools/classify-test-tier.js): no child_process, no real process launched, no
// sleep, no wall-clock assertion. Proves exit-code passthrough + release, SIGTERM forwarding, the
// >24h and unknown-scope refusals, list/release(--force)/not-holder, and the hold→keeper round trip.
// The real-process behaviour is proven later by a dev-instance proof script.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = require('../../../tools/restart-inhibit');
const lib = require('../lib/restart-inhibitors');

let tmpRoot = '';
let dirSeq = 0;
let saved = {};

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-inhibit-cli-'));
  saved = { CTM_RESTART_INHIBITOR_DIR: process.env.CTM_RESTART_INHIBITOR_DIR };
});

test.after(() => {
  if (saved.CTM_RESTART_INHIBITOR_DIR === undefined) delete process.env.CTM_RESTART_INHIBITOR_DIR;
  else process.env.CTM_RESTART_INHIBITOR_DIR = saved.CTM_RESTART_INHIBITOR_DIR;
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch { /* expected: best-effort temp cleanup */ }
});

const freshDir = () => {
  dirSeq += 1;
  const dir = path.join(tmpRoot, `reg-${dirSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const filesIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')) : []);

// A fake child: an EventEmitter with kill()/stdout/unref, so main() can register its handlers and the
// test can drive 'exit'/'data' itself.
function fakeChild() {
  const child = new EventEmitter();
  child.killed = [];
  child.stdoutDestroyed = false;
  child.unrefed = false;
  child.kill = (signal) => { child.killed.push(signal); return true; };
  child.unref = () => { child.unrefed = true; };
  child.stdout = Object.assign(new EventEmitter(), {
    setEncoding() {},
    destroy() { child.stdoutDestroyed = true; },
  });
  return child;
}

// A fake process.exit() THROWS the way the real one never returns, so the CLI's `exitWith()` really
// is terminal here and a test can read the code it exited with.
const EXIT = Symbol('exit-code');
const isExit = (error) => Boolean(error) && typeof error === 'object' && EXIT in error;

// The deps seam: the spawn function records children, proc records exits and the signal handlers,
// stdout/stderr are captured strings, and every timer is a no-op token whose tick the test can call.
function makeHarness(overrides = {}) {
  const events = { exits: [], handlers: {}, stdout: '', stderr: '', ticks: [], unrefs: 0 };
  const children = [];
  const deps = {
    spawn: (command, args, options) => {
      const child = fakeChild();
      child.command = command;
      child.args = args;
      child.options = options;
      children.push(child);
      return child;
    },
    env: {},
    stdout: { write: (chunk) => { events.stdout += chunk; } },
    stderr: { write: (chunk) => { events.stderr += chunk; } },
    proc: {
      pid: process.pid,
      on: (signal, handler) => { events.handlers[signal] = handler; },
      exit: (code) => {
        events.exits.push(code);
        const stop = new Error(`process.exit(${code})`);
        stop[EXIT] = code;
        throw stop;
      },
    },
    execPath: process.execPath,
    setInterval: (fn) => { events.ticks.push(fn); return { unref() { events.unrefs += 1; } }; },
    clearInterval: () => {},
    now: () => Date.now(),
    ...overrides,
  };
  return { deps, events, children };
}

// Run a subcommand the way the OS would: swallow the process.exit() sentinel.
async function run(argv, h) {
  try {
    await cli.main(argv, h.deps);
  } catch (error) {
    if (!isExit(error)) throw error;
  }
}

// Fire a callback (an EventEmitter emit) that may reach process.exit().
function fire(fn) {
  try {
    fn();
  } catch (error) {
    if (!isExit(error)) throw error;
  }
}

// ── exit-code passthrough, no file left ───────────────────────────────────────────────────
test('run exits with the child code and leaves no inhibitor file', async () => {
  const dir = freshDir();
  const h = makeHarness({ env: { CTM_RESTART_INHIBITOR_DIR: dir } });

  await run(['run', '--scope', 'restart', '--reason', 'exit-3 probe', '--hold', '30m', '--', 'node', '-e', 'x'], h);

  assert.equal(filesIn(dir).length, 1, 'the hold is acquired before the child exits');
  const child = h.children[0];
  assert.equal(child.command, 'node');
  fire(() => child.emit('exit', 3, null));

  assert.deepEqual(h.events.exits, [3]);
  assert.deepEqual(filesIn(dir), [], 'the hold is released on exit');
});

// ── SIGTERM forwards to the child and releases ────────────────────────────────────────────
test('SIGTERM to the CLI is forwarded to the child and releases the hold', async () => {
  const dir = freshDir();
  const h = makeHarness({ env: { CTM_RESTART_INHIBITOR_DIR: dir } });

  await run(['run', '--scope', 'restart', '--reason', 'sig probe', '--hold', '30m', '--', 'node', '-e', 'x'], h);
  const child = h.children[0];
  assert.equal(filesIn(dir).length, 1, 'the CLI acquired a hold before we signal it');

  h.events.handlers.SIGTERM();
  assert.deepEqual(child.killed, ['SIGTERM'], 'SIGTERM reached the child');

  fire(() => child.emit('exit', 0, null));
  assert.deepEqual(h.events.exits, [0]);
  assert.deepEqual(filesIn(dir), [], 'the hold was released on exit');
});

// ── a duration above 24h is refused with exit 2 ──────────────────────────────────────────────────
test('run refuses a hold longer than 24h with exit 2', async () => {
  const dir = freshDir();
  const h = makeHarness({ env: { CTM_RESTART_INHIBITOR_DIR: dir } });

  await run(['run', '--scope', 'restart', '--reason', 'too long', '--hold', '25h', '--', 'node', '-e', 'x'], h);

  assert.deepEqual(h.events.exits, [2]);
  assert.match(h.events.stderr, /exceeds the 24h maximum/);
  assert.deepEqual(filesIn(dir), []);
  assert.equal(h.children.length, 0, 'nothing is launched for a refused duration');
});

// ── an unknown scope is refused with exit 2 ──────────────────────────────────────────────────────
test('run refuses an unknown scope with exit 2', async () => {
  const dir = freshDir();
  const h = makeHarness({ env: { CTM_RESTART_INHIBITOR_DIR: dir } });

  await run(['run', '--scope', 'bogus', '--reason', 'x', '--hold', '1m', '--', 'node', '-e', 'x'], h);

  assert.deepEqual(h.events.exits, [2]);
  assert.match(h.events.stderr, /unknown scope: bogus/);
  assert.deepEqual(filesIn(dir), []);
});

// ── list shows a hold live; release --force removes it ───────────────────────────────────────────
test('list --json reports a held entry live and release --force removes it', async () => {
  const dir = freshDir();
  const h = makeHarness({ env: { CTM_RESTART_INHIBITOR_DIR: dir } });
  const entry = lib.acquire({ scopes: ['build'], reason: 'owner hold', dir });

  await run(['list', '--json'], h);
  const entries = JSON.parse(h.events.stdout);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, entry.id);
  assert.equal(entries[0].state, 'live');
  assert.deepEqual(entries[0].scopes, ['build']);

  await run(['release', entry.id, '--force'], h);
  assert.ok(h.events.stdout.includes(`released ${entry.id}`));
  assert.deepEqual(filesIn(dir), [], 'release --force removes the file');
});

// ── release by a non-holder without --force refuses ──────────────────────────────────────────────
test('release without --force refuses when the caller is not the holder', async () => {
  const dir = freshDir();
  const h = makeHarness({ env: { CTM_RESTART_INHIBITOR_DIR: dir } });
  const entry = lib.acquire({
    scopes: ['build'],
    reason: 'foreign',
    dir,
    holder: { pid: 2, start_token: 'ticks:foreign', host: 'h', cmd: 'x' },
  });

  await run(['release', entry.id], h);

  assert.deepEqual(h.events.exits, [1]);
  assert.match(h.events.stderr, /not released \(not_holder\)/);
  assert.equal(filesIn(dir).includes(`${entry.id}.json`), true, 'the file survives a refused release');
});

// ── hold: spawn a detached keeper and print the id it reports ────────────────────────────────────
test('hold spawns a detached keeper and prints the id it reports', async () => {
  const dir = freshDir();
  const h = makeHarness({ env: { CTM_RESTART_INHIBITOR_DIR: dir } });

  await run(['hold', '--scope', 'build', '--reason', 'owner hold', '--for', '5m'], h);

  const child = h.children[0];
  assert.equal(child.args[1], '__keeper');
  assert.equal(child.options.detached, true);
  assert.equal(h.events.exits.length, 0, 'the parent waits for the keeper to report an id');

  fire(() => child.stdout.emit('data', 'inh_0123456789abcdef\n'));
  assert.deepEqual(h.events.exits, [0]);
  assert.equal(h.events.stdout, 'inh_0123456789abcdef\n');
  assert.equal(child.unrefed, true, 'the parent detaches from the keeper once the id is in hand');
});

// ── keeper: acquires with itself as holder; a released file ends it ──────────────────────────────
test('the keeper acquires with itself as holder and exits when its file is released', () => {
  const dir = freshDir();
  const h = makeHarness({ env: { CTM_RESTART_INHIBITOR_DIR: dir } });
  const payload = JSON.stringify({ scopes: ['build'], reason: 'keeper', holdMs: 60_000, cmd: 'restart-inhibit hold --scope build' });

  cli.cmdKeeper([payload], h.deps);
  const id = h.events.stdout.trim();
  assert.match(id, /^inh_[0-9a-f]{16}$/);
  assert.equal(filesIn(dir).includes(`${id}.json`), true, 'the keeper wrote its own hold');
  assert.equal(h.events.exits.length, 0, 'the keeper keeps holding while its file exists');
  assert.equal(h.events.ticks.length, 1, 'the keeper registered its tick');
  assert.equal(h.events.unrefs, 0, 'the keeper tick must stay ref\'d so the keeper outlives its parent');

  fs.unlinkSync(path.join(dir, `${id}.json`));
  fire(() => h.events.ticks[0]());
  assert.deepEqual(h.events.exits, [0], 'a released file ends the keeper');
});

// ── keeper: a hold that is never renewed is force-released at its deadline ───────────────────────
test('the keeper releases its own expired hold', () => {
  const dir = freshDir();
  const clock = { t: Date.UTC(2026, 0, 1, 0, 0, 0) };
  const h = makeHarness({ env: { CTM_RESTART_INHIBITOR_DIR: dir }, now: () => clock.t });
  const payload = JSON.stringify({ scopes: ['restart'], reason: 'expiring keeper', holdMs: 60_000, cmd: 'restart-inhibit hold' });

  cli.cmdKeeper([payload], h.deps);
  const id = h.events.stdout.trim();
  assert.equal(filesIn(dir).includes(`${id}.json`), true);
  assert.equal(h.events.exits.length, 0, 'still live before the deadline');
  assert.equal(h.events.unrefs, 0, 'the keeper tick must stay ref\'d');

  clock.t += 60_000;
  fire(() => h.events.ticks[0]());
  assert.deepEqual(h.events.exits, [0]);
  assert.deepEqual(filesIn(dir), [], 'the expired hold is force-released');
});

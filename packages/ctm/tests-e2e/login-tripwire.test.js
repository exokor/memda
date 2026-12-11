'use strict';

// Tests for
// packages/ctm/lib/login-tripwire.js, plus the tools/sandbox-cli.js `run` contract
// (Exit 98 on a login screen) and its guard-off negative control.
//
// No test here runs the real `gh`, `claude` or `codex`: the pty fixture is /bin/sh printing a
// measured login-screen line, and the CLI test spawns the repo's own tools/sandbox-cli.js.
//
// NOTE (reported to the lead, not fixed here): this file drives node-pty, so
// tools/tier-placement-lint.js classifies tests/ files that spawn as integration; the unit-tier
// placement for this file needs either a tests-integration/ move or a
// lint/test-tier-baseline.json entry -- both outside this change's owned files.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const pty = require('node-pty');

const { LOGIN_PATTERNS, WINDOW_CHARS, createLoginTripwire, attachToPty, armSessionLoginTripwire } = require('../lib/login-tripwire');
const { waitFor } = require('../../../tools/wait-for');

const SANDBOX_CLI = path.join(__dirname, '..', '..', '..', 'tools', 'sandbox-cli.js');

// Measured samples. Each positive string is what the real CLI/screen printed (or the URL shape
// the Acme plugin wrapper opens); each negative is a benign line that must NOT trip.
const POSITIVE_SAMPLES = [
  { id: 'claude-login-picker', text: 'Select login method:\n  ❯ 1. Claude account with subscription\n' },
  { id: 'claude-oauth-url', text: 'Browser didn\'t open? Use the url below to sign in\nhttps://claude.com/cai/oauth/authorize?code=abc\n' },
  { id: 'claude-oauth-url', text: 'Opening https://claude.ai/oauth/authorize?client_id=x\n' },
  { id: 'claude-not-logged-in', text: 'Not logged in · Please run /login\n' },
  { id: 'github-device-login', text: '! First copy your one-time code: 1234-5678\nOpen https://github.com/login/device in your browser\n' },
  { id: 'github-device-login', text: 'https://github.com/login/oauth/authorize?client_id=Iv1.x\n' },
];

const NEGATIVE_SAMPLES = ['login', '/model opus', 'Welcome to Claude Code', 'Please run /login', 'Select a model'];

// ---------------------------------------------------------------------------
// Every pattern trips; benign lines do not
// ---------------------------------------------------------------------------

test('LOGIN_PATTERNS covers the seven measured shapes and WINDOW_CHARS bounds the window', () => {
  assert.deepEqual(LOGIN_PATTERNS.map((pattern) => pattern.id), [
    'claude-login-picker',
    'claude-oauth-url',
    'claude-not-logged-in',
    'github-device-login',
    'codex-login-picker',
    'codex-browser-login',
    'codex-device-login',
  ]);
  assert.ok(WINDOW_CHARS >= 256);
});

for (const sample of POSITIVE_SAMPLES) {
  test(`Trips on ${sample.id}`, () => {
    const trips = [];
    const tripwire = createLoginTripwire({ onTrip: (record) => trips.push(record) });
    assert.equal(tripwire.feed(sample.text), true);
    assert.equal(tripwire.tripped, true);
    assert.equal(trips.length, 1);
    assert.equal(trips[0].id, sample.id);
    assert.ok(trips[0].excerpt.length <= 160);
    assert.equal(tripwire.match.id, sample.id);
  });
}

for (const negative of NEGATIVE_SAMPLES) {
  test(`Does not trip on ${JSON.stringify(negative)}`, () => {
    const trips = [];
    const tripwire = createLoginTripwire({ onTrip: (record) => trips.push(record) });
    assert.equal(tripwire.feed(negative), false);
    assert.equal(tripwire.tripped, false);
    assert.equal(tripwire.match, null);
    assert.equal(trips.length, 0);
  });
}

test('A pattern split across two feed() calls still trips', () => {
  const trips = [];
  const tripwire = createLoginTripwire({ onTrip: (record) => trips.push(record) });

  assert.equal(tripwire.feed('Select login '), false);
  assert.equal(tripwire.feed('method:\n  ❯ 1. Claude account with subscription\n'), true);
  assert.equal(trips.length, 1);
  assert.equal(trips[0].id, 'claude-login-picker');
  assert.match(trips[0].excerpt, /Select login method/);
});

test('A pattern wrapped in ANSI colour codes (and split mid-escape) still trips', () => {
  const trips = [];
  const tripwire = createLoginTripwire({ onTrip: (record) => trips.push(record) });

  // CSI colour wrappers around the words, split so the first chunk ends inside the escape.
  assert.equal(tripwire.feed('\x1b[1m\x1b[3'), false);
  assert.equal(tripwire.feed('8mSelect login\x1b[0m \x1b[1mmethod\x1b[0m:\r\n'), true);
  assert.equal(trips.length, 1);
  assert.equal(trips[0].id, 'claude-login-picker');

  // OSC title sequence in front of an OAuth URL.
  const second = [];
  const other = createLoginTripwire({ onTrip: (record) => second.push(record) });
  assert.equal(other.feed('\x1b]0;claude\x07https://claude.com/cai/oauth/authorize'), true);
  assert.equal(second[0].id, 'claude-oauth-url');
  assert.ok(!second[0].excerpt.includes('\x1b'), 'the excerpt is ANSI-free');
});

test('After tripping, feed() is a no-op that keeps reporting tripped and onTrip fires once', () => {
  const trips = [];
  const tripwire = createLoginTripwire({ onTrip: (record) => trips.push(record) });

  assert.equal(tripwire.feed('Select login method'), true);
  assert.equal(tripwire.feed('Select login method'), true);
  assert.equal(tripwire.feed('\x1b[0mhttps://github.com/login/device'), true);
  assert.equal(trips.length, 1, 'onTrip is called exactly once');
});

test('createLoginTripwire defaults to a no-op onTrip', () => {
  const tripwire = createLoginTripwire();
  assert.equal(tripwire.feed('Select login method'), true);
  assert.equal(tripwire.tripped, true);
});

// ---------------------------------------------------------------------------
// Codex patterns.
// The literals are the ones measured in the codex-cli 0.163.0 binary (see the provenance comment
// in lib/login-tripwire.js); no real codex is ever run here.
// ---------------------------------------------------------------------------

// Each literal is cut MID-WORD into two chunks and the pair is wrapped in `\x1b[1m` … `\x1b[0m`,
// so the test only passes if the strip-then-rolling-window path really joins across chunks.
const CODEX_POSITIVE_CHUNKS = [
  { id: 'codex-login-picker', chunks: ['\x1b[1mSign in with Dev', 'ice Code\x1b[0m\n'] },
  { id: 'codex-browser-login', chunks: ['\x1b[1mFinish signing in v', 'ia your browser\x1b[0m\n'] },
  // codex-device-login has two alternatives: the device URL and the one-time-code prompt.
  { id: 'codex-device-login', chunks: ['\x1b[1mhttps://auth.openai.com/co', 'dex/device\x1b[0m\n'] },
  { id: 'codex-device-login', chunks: ['\x1b[1mEnter this one-t', 'ime code\x1b[0m\n'] },
];

for (const sample of CODEX_POSITIVE_CHUNKS) {
  test(`Trips on ${sample.id} when the literal is split across two ANSI-wrapped chunks`, () => {
    const trips = [];
    const tripwire = createLoginTripwire({ onTrip: (record) => trips.push(record) });

    assert.equal(tripwire.feed(sample.chunks[0]), false, 'the first (partial) chunk must not trip');
    assert.equal(tripwire.feed(sample.chunks[1]), true);
    assert.equal(tripwire.tripped, true);
    assert.equal(trips.length, 1);
    assert.equal(trips[0].id, sample.id);
    assert.equal(tripwire.match.id, sample.id);
    assert.ok(!trips[0].excerpt.includes('\x1b'), 'the excerpt is ANSI-free');
  });
}

// Appending the bare literal "Sign in with ChatGPT" to LOGIN_PATTERNS would kill an
// authenticated session -- codex 0.163.0 prints it in plain status lines. These must NOT trip.
const CODEX_NEGATIVE_SAMPLES = [
  'Sign in with ChatGPT to use /usage.',
  'Sign in with ChatGPT and retry',
];

for (const negative of CODEX_NEGATIVE_SAMPLES) {
  test(`Does not trip on the codex status line ${JSON.stringify(negative)}`, () => {
    const trips = [];
    const tripwire = createLoginTripwire({ onTrip: (record) => trips.push(record) });

    // Fed whole AND split, so a future "Sign in with ChatGPT" pattern fails here either way.
    assert.equal(tripwire.feed(negative), false);
    assert.equal(tripwire.feed(negative.slice(0, 12)), false);
    assert.equal(tripwire.feed(negative.slice(12)), false);
    assert.equal(tripwire.tripped, false);
    assert.equal(tripwire.match, null);
    assert.equal(trips.length, 0);
  });
}

// ---------------------------------------------------------------------------
// attachToPty kills the pty on a login screen and drops later input
// ---------------------------------------------------------------------------

test('attachToPty kills the pty within 2 s of a login screen and makes write() a no-op', async () => {
  const proc = pty.spawn('/bin/sh', ['-c', 'printf "Select login method:\n"; sleep 30'], {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: process.env.HOME,
    env: { ...process.env },
  });
  const originalWrite = proc.write;
  const trips = [];
  let exit = null;
  proc.onExit((event) => {
    exit = event;
  });

  const tripwire = attachToPty(proc, { onTrip: (record) => trips.push(record) });

  await waitFor(() => trips.length > 0, { label: 'login tripwire trip' });
  await waitFor(() => exit !== null, { label: 'pty exit after the tripwire kill' });

  assert.equal(trips.length, 1, 'onTrip is called once');
  assert.equal(trips[0].id, 'claude-login-picker');
  assert.equal(trips[0].pid, proc.pid);
  assert.equal(tripwire.tripped, true);
  assert.notEqual(proc.write, originalWrite, 'write is replaced');
  assert.equal(proc.write('1\r'), undefined, 'a later keystroke into the picker is a no-op');
});

// ---------------------------------------------------------------------------
// armSessionLoginTripwire: arming is gated on the sandbox
// env itself (CTM_SANDBOX_TRIPWIRE_LOG + CTM_SANDBOX_CLI_GUARD), never on a caller-passed flag.
// ---------------------------------------------------------------------------

// A proc-shaped stub is enough for the NOT-ARMED cases: the contract is that nothing at all is
// wired to it (no onData subscription, no kill).
function inertProcStub() {
  return { pid: 4242, onData: () => { throw new Error('onData must not be reached when not armed'); }, write: () => {} };
}

test('armSessionLoginTripwire is a no-op without CTM_SANDBOX_TRIPWIRE_LOG (unguarded env never arms)', () => {
  const env = { ...process.env };
  delete env.CTM_SANDBOX_TRIPWIRE_LOG;
  assert.equal(armSessionLoginTripwire({ proc: inertProcStub(), env, onBlocked: () => {} }), null);
  assert.equal(armSessionLoginTripwire({ proc: inertProcStub(), env: {}, onBlocked: () => {} }), null);
  // An EMPTY log path is the same as unset.
  assert.equal(armSessionLoginTripwire({ proc: inertProcStub(), env: { CTM_SANDBOX_TRIPWIRE_LOG: '' }, onBlocked: () => {} }), null);
});

test('armSessionLoginTripwire is a no-op when CTM_SANDBOX_CLI_GUARD=0 (negative control)', () => {
  const trips = [];
  const env = { CTM_SANDBOX_TRIPWIRE_LOG: path.join(os.tmpdir(), 'never-used.jsonl'), CTM_SANDBOX_CLI_GUARD: '0' };
  assert.equal(armSessionLoginTripwire({ proc: inertProcStub(), env, onBlocked: (r) => trips.push(r) }), null);
  assert.equal(trips.length, 0);
});

test('With the sandbox env, a login-picker PTY is killed by the tripwire, onBlocked fires once, and one JSON line lands in the log', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-arm-tripwire-'));
  const logPath = path.join(dir, 'sandbox-tripwire.jsonl');
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const proc = pty.spawn('/bin/sh', ['-c', "printf 'Select login method:\\n'; sleep 30"], {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: os.tmpdir(),
    env: { ...process.env },
  });
  const blocks = [];
  let exit = null;
  proc.onExit((event) => { exit = event; });

  const tripwire = armSessionLoginTripwire({
    proc,
    env: { CTM_SANDBOX_TRIPWIRE_LOG: logPath },
    onBlocked: (record) => blocks.push(record),
  });
  assert.ok(tripwire, 'armed');

  await waitFor(() => exit !== null, { label: 'pty exit after the tripwire kill' });
  assert.equal(blocks.length, 1, 'onBlocked fired exactly once');
  assert.equal(blocks[0].id, 'claude-login-picker');
  assert.equal(blocks[0].pid, proc.pid);
  assert.equal(tripwire.tripped, true);
  assert.equal(proc.write('1\r'), undefined, 'a later keystroke cannot reach the picker');

  // Causal proof that the tripwire -- not the fixture's own `sleep 30` -- ended the PTY: the trip
  // record above fired, and the exit the PTY reported IS the SIGKILL killProcessGroup sent.
  // node-pty encodes a SIGKILLed process group as { signal: 9 } or the shell-style { exitCode: 137 },
  // depending on whether it read the wait status before the socket closed (same pair as
  // tests-integration/pool-login-tripwire.test.js); elapsed time is never asserted.
  const diedBySigkill = Number(exit.signal) === 9 || Number(exit.exitCode) === 137;
  assert.ok(diedBySigkill, `the picker PTY died by the tripwire's SIGKILL, not by its own exit (${JSON.stringify(exit)})`);

  // The record is written with async fs.promises.appendFile (the pool multiplexes every PTY, so a
  // sync site here would stall the others) -- poll rather than assume it already landed.
  await waitFor(() => {
    try { return fs.readFileSync(logPath, 'utf8').trim().length > 0; } catch { return false; }
  }, { label: 'tripwire log line' });

  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1, 'exactly one JSON line');
  const record = JSON.parse(lines[0]);
  assert.equal(record.kind, 'login-attempt-blocked');
  assert.equal(record.id, 'claude-login-picker');
  assert.match(record.excerpt, /Select login method/);
  assert.equal(record.pid, proc.pid);
  assert.equal(typeof record.at, 'string');
  assert.equal(new Date(record.at).toISOString(), record.at, '`at` is an ISO timestamp');
});

// ---------------------------------------------------------------------------
// tools/sandbox-cli.js run -- exit 98 on a login screen
// ---------------------------------------------------------------------------

test('tools/sandbox-cli.js run exits 98 on a login screen and kills the child', () => {
  // The fixture's own lifetime is 30 s, so a tripwire that did not kill it would be stopped by
  // spawnSync's bound (ETIMEDOUT, null status) instead of returning 98 -- the bound is a hang
  // guard, not a latency assertion (AGENTS.md: never make a gate test depend on a real-clock
  // threshold). Measured: 120/120 runs returned 98, max 553 ms, no escaped `sleep` orphan.
  const result = spawnSync(
    process.execPath,
    [SANDBOX_CLI, 'run', '--', '/bin/sh', '-c', 'echo "Select login method"; sleep 30'],
    { encoding: 'utf8', timeout: 10000 },
  );

  assert.equal(result.error, undefined);
  assert.equal(result.status, 98);
  assert.match(result.stderr, /sandbox-cli: login attempt blocked \(claude-login-picker\)/);
});

test('tools/sandbox-cli.js run passes through a clean run and returns its exit code', () => {
  const result = spawnSync(
    process.execPath,
    [SANDBOX_CLI, 'run', '--', '/bin/sh', '-c', 'echo "Welcome to Claude Code"; exit 7'],
    { encoding: 'utf8', timeout: 10000 },
  );

  assert.equal(result.error, undefined);
  assert.equal(result.status, 7, 'the child code is returned unchanged');
  assert.match(result.stdout, /Welcome to Claude Code/);
  assert.doesNotMatch(result.stderr, /login attempt blocked/);
});

test('meta: with CTM_SANDBOX_CLI_GUARD=0 the same login-screen fixture is NOT killed (the guard is load-bearing)', () => {
  const result = spawnSync(
    process.execPath,
    [SANDBOX_CLI, 'run', '--', '/bin/sh', '-c', 'echo "Select login method"; exit 0'],
    { env: { ...process.env, CTM_SANDBOX_CLI_GUARD: '0' }, encoding: 'utf8', timeout: 10000 },
  );

  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, 'without the mechanism the fixture runs to its own exit code');
  assert.doesNotMatch(result.stderr, /login attempt blocked/);
});

test('tools/sandbox-cli.js env prints the sandbox env as JSON with the shim dir first on PATH', () => {
  const result = spawnSync(process.execPath, [SANDBOX_CLI, 'env'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0);

  const env = JSON.parse(result.stdout);
  const entries = env.PATH.split(path.delimiter);
  assert.equal(entries[0], path.join(__dirname, '..', '..', 'shared', 'sandbox-shims'));
  assert.equal(entries.filter((entry) => entry.includes('/.claude/plugins/')).length, 0);
  assert.equal(env.GH_PROMPT_DISABLED, '1');
  assert.equal(env.GH_TOKEN, undefined);
});

test('tools/sandbox-cli.js refuses a malformed run invocation with the usage exit code', () => {
  const result = spawnSync(process.execPath, [SANDBOX_CLI, 'run'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage:/);
});

// The `run --require-claude-auth` -> exit 99 mapping is NOT covered here: the sandbox PATH always
// keeps the real install dirs, so a fake `claude` cannot be injected through the CLI without the
// real CLI being reachable. The preflight refusal itself is covered (with fake claude scripts) in
// tests/sandbox-cli-preflight.test.js; the CLI wiring is reported as unmeasured.


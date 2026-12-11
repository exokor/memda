'use strict';
// The per-session inbox watcher, and the drain branch that
// feeds it.
//
// What these tests pin:
//   With no live lock the fact is typed as today (PTY) and the inbox stays untouched;
//   Two arms produce ONE watcher — the second exits 0 at once;
//   exit 2 the first unread record's text reaches stderr, and the consumed offset advances so a
//          re-arm cannot print the same fact a second time;
//   A lock older than its own deadline — or one whose pid is gone — reads NOT live;
//   Codex and a flag-off process keep PTY typing.
//
// Every test injects the state dir (a temp dir — never ~/.memda), the clock and the sleep; nothing
// here sleeps on a real clock, starts a CTM process, or touches a real session.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');

const inbox = require('../lib/session-inbox-watch');
const { createLocalSubmit } = require('../lib/program/events-wiring');

const SESSION = 'ctm-session-abc';
const OTHER_SESSION = 'ctm-session-other';
const DRAIN_TEXT = 'Lane web: your review of the schema change is blocking the batch.';

// ─── fixtures ──────────────────────────────────────────────────────────────────────────────────

const tempDirs = [];
function tempDir(prefix = 'ctm-session-inbox-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

process.on('exit', () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});

/** A monotonic fake clock whose sleep advances it, so every bounded loop terminates. */
function fakeClock(start = 1_763_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, sleep: async (ms) => { t += ms; } };
}

/** A stderr sink the watcher writes to instead of the real stream. */
function stderrSink() {
  const chunks = [];
  return { chunks, write: (chunk) => { chunks.push(String(chunk)); return true; }, text: () => chunks.join('') };
}

/** The lock body this module writes, with per-test pid/deadline. */
function writeLock(stateDir, sessionId, { pid = process.pid, deadlineAtMs, startedAtMs = 0 } = {}) {
  const file = inbox.lockPathFor(stateDir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, pid, started_at_ms: startedAtMs, deadline_at_ms: deadlineAtMs }), { mode: 0o600 });
  return file;
}

/** A `S` double: `getSession` over a plain map, `detectAgentType` over the session's own cmd. */
function fakeServer(sessions) {
  return {
    sessions,
    getSession: (id) => sessions[id] || null,
    detectAgentType: (cmd) => (/codex/.test(String(cmd || '')) ? 'codex' : (/claude/.test(String(cmd || '')) ? 'claude' : '')),
    remoteSessionsApi: {
      submissions: [],
      _sendRemoteTerminalSubmission(_auth, sessionId, text, opts) {
        this.submissions.push({ sessionId, text, opts });
        return { ok: true };
      },
    },
  };
}

const claudeSession = { ctmSessionId: SESSION, agentType: 'claude', cmd: 'claude --resume' };

// The flag lives in process.env, so it is set per test and restored in after(); never at module
// top level.
let savedWakeBudget;
before(() => { savedWakeBudget = process.env.CTM_WAKE_BUDGET; });
after(() => {
  if (savedWakeBudget === undefined) delete process.env.CTM_WAKE_BUDGET;
  else process.env.CTM_WAKE_BUDGET = savedWakeBudget;
});

// ─── The drain's branch ─────────────────────────────────────────────────────────────────

test('no live lock — the fact is typed into the PTY and the inbox is untouched', async () => {
  const stateDir = tempDir();
  const S = fakeServer({ [SESSION]: claudeSession });
  const submit = createLocalSubmit(S, { stateDir });
  const answer = await submit({ sessionId: SESSION, text: DRAIN_TEXT, clientMessageId: 'pe-1' });
  assert.deepStrictEqual(answer, { ok: true });
  assert.strictEqual(S.remoteSessionsApi.submissions.length, 1, 'the PTY path was called exactly once');
  assert.strictEqual(S.remoteSessionsApi.submissions[0].text, DRAIN_TEXT);
  assert.strictEqual(fs.existsSync(inbox.inboxPathFor(stateDir, SESSION)), false, 'no inbox file was created');
});

test('a live lock — the fact goes to the inbox and the PTY is never called', async () => {
  const stateDir = tempDir();
  // The lock's deadline is a REAL timestamp here: the drain reads it with the production clock
  // (`inboxWatchLive`'s default `Date.now`), which is exactly the coupling mitigation relies on.
  writeLock(stateDir, SESSION, { deadlineAtMs: Date.now() + 60_000 });
  const S = fakeServer({ [SESSION]: claudeSession });
  const answer = await createLocalSubmit(S, { stateDir })({ sessionId: SESSION, text: DRAIN_TEXT, clientMessageId: 'pe-2' });
  // `deliveredVia` rides the submit answer the drain settles the rows `delivered` on.
  assert.deepStrictEqual(answer, { ok: true, deliveredVia: 'inbox-watch' });
  assert.strictEqual(S.remoteSessionsApi.submissions.length, 0, 'the PTY path was NOT called');
  const raw = fs.readFileSync(inbox.inboxPathFor(stateDir, SESSION), 'utf8');
  assert.match(raw, /^\{.*\}\n$/, 'exactly one JSON line');
  assert.strictEqual(JSON.parse(raw.trim()).text, DRAIN_TEXT);
});

test('a lock older than its deadline is not live — the fact falls back to the PTY', async () => {
  const stateDir = tempDir();
  writeLock(stateDir, SESSION, { deadlineAtMs: Date.now() - 1 });
  const S = fakeServer({ [SESSION]: claudeSession });
  const answer = await createLocalSubmit(S, { stateDir })({ sessionId: SESSION, text: DRAIN_TEXT, clientMessageId: 'pe-3' });
  assert.deepStrictEqual(answer, { ok: true });
  assert.strictEqual(S.remoteSessionsApi.submissions.length, 1);
  assert.strictEqual(fs.existsSync(inbox.inboxPathFor(stateDir, SESSION)), false);
});

test('a lock whose pid is gone is not live — the fact falls back to the PTY', async () => {
  const stateDir = tempDir();
  // A pid that cannot be alive: 2^22 - 1 is above every Linux pid_max default and is not a running
  // process here (the same reasoning worker-watch's own stale-pid test uses).
  writeLock(stateDir, SESSION, { pid: 4194303, deadlineAtMs: Date.now() + 60_000 });
  const S = fakeServer({ [SESSION]: claudeSession });
  const answer = await createLocalSubmit(S, { stateDir })({ sessionId: SESSION, text: DRAIN_TEXT, clientMessageId: 'pe-4' });
  assert.deepStrictEqual(answer, { ok: true });
  assert.strictEqual(S.remoteSessionsApi.submissions.length, 1);
});

test('a Codex target keeps PTY typing even with a live lock', async () => {
  const stateDir = tempDir();
  writeLock(stateDir, SESSION, { deadlineAtMs: Date.now() + 60_000 });
  const S = fakeServer({ [SESSION]: { ctmSessionId: SESSION, agentType: 'codex', cmd: 'codex' } });
  const answer = await createLocalSubmit(S, { stateDir })({ sessionId: SESSION, text: DRAIN_TEXT, clientMessageId: 'pe-5' });
  assert.deepStrictEqual(answer, { ok: true });
  assert.strictEqual(S.remoteSessionsApi.submissions.length, 1);
  assert.strictEqual(fs.existsSync(inbox.inboxPathFor(stateDir, SESSION)), false);
});

test('CTM_WAKE_BUDGET=0 keeps PTY typing even with a live lock', async () => {
  const stateDir = tempDir();
  writeLock(stateDir, SESSION, { deadlineAtMs: Date.now() + 60_000 });
  process.env.CTM_WAKE_BUDGET = '0';
  try {
    const S = fakeServer({ [SESSION]: claudeSession });
    const answer = await createLocalSubmit(S, { stateDir })({ sessionId: SESSION, text: DRAIN_TEXT, clientMessageId: 'pe-6' });
    assert.deepStrictEqual(answer, { ok: true });
    assert.strictEqual(S.remoteSessionsApi.submissions.length, 1);
    assert.strictEqual(fs.existsSync(inbox.inboxPathFor(stateDir, SESSION)), false);
  } finally {
    delete process.env.CTM_WAKE_BUDGET;
  }
});

test('the drain really wires createLocalSubmit into the pool (production path, not just the helper)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'program', 'events-wiring.js'), 'utf8');
  assert.match(source, /localSubmit:\s*createLocalSubmit\(S\)/, 'startProgramEvents must hand the pool the local submit');
});

// ─── the watcher: exit 2 + stderr text ────────────────────────────────────────────────────────

test('an appended record prints its text to stderr and exits 2', async () => {
  const stateDir = tempDir();
  const clock = fakeClock();
  await inbox.appendInbox(SESSION, DRAIN_TEXT, { stateDir });
  const err = stderrSink();
  const code = await inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: err }, now: clock.now, sleep: clock.sleep });
  assert.strictEqual(code, 2, 'exit 2 wakes the session');
  assert.strictEqual(err.text(), `${DRAIN_TEXT}\n`);
});

test('the consumed offset advances, so a re-armed watcher never prints the same fact twice', async () => {
  const stateDir = tempDir();
  const clock = fakeClock();
  await inbox.appendInbox(SESSION, 'first fact', { stateDir });
  const first = stderrSink();
  assert.strictEqual(await inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: first }, now: clock.now, sleep: clock.sleep }), 2);
  assert.strictEqual(first.text(), 'first fact\n');
  const mark = JSON.parse(fs.readFileSync(inbox.offsetPathFor(stateDir, SESSION), 'utf8'));
  assert.strictEqual(mark.consumed, 1, 'the consumed mark advances by the record it printed');
  assert.ok(mark.bytes > 0, 'and records the length it read, so a replaced inbox cannot hide a fact');
  // A second record is a NEW fact: the re-armed watcher prints just that one.
  await inbox.appendInbox(SESSION, 'second fact', { stateDir });
  const second = stderrSink();
  assert.strictEqual(await inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: second }, now: clock.now, sleep: clock.sleep }), 2);
  assert.strictEqual(second.text(), 'second fact\n');
});

test('an offset that outlives its inbox still delivers the next record (never a silently skipped fact)', async () => {
  const stateDir = tempDir();
  const clock = fakeClock();
  await inbox.appendInbox(SESSION, 'gone with the file', { stateDir });
  await inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: stderrSink() }, now: clock.now, sleep: clock.sleep });
  fs.rmSync(inbox.inboxPathFor(stateDir, SESSION));
  await inbox.appendInbox(SESSION, 'a new fact', { stateDir });
  const err = stderrSink();
  assert.strictEqual(await inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: err }, now: clock.now, sleep: clock.sleep }), 2);
  assert.strictEqual(err.text(), 'a new fact\n');
});

test('records are appended atomically as one JSON line each, and reader/writer never share the state dir', async () => {
  const stateDir = tempDir();
  await inbox.appendInbox(SESSION, 'one\nwith a newline', { stateDir });
  await inbox.appendInbox(OTHER_SESSION, 'another session', { stateDir });
  const mine = fs.readFileSync(inbox.inboxPathFor(stateDir, SESSION), 'utf8').split('\n').filter(Boolean);
  assert.strictEqual(mine.length, 1, 'one record per append, even with an embedded newline');
  assert.strictEqual(JSON.parse(mine[0]).text, 'one\nwith a newline');
  assert.notStrictEqual(inbox.inboxPathFor(stateDir, SESSION), inbox.inboxPathFor(stateDir, OTHER_SESSION));
});

// ─── One watcher per session ───────────────────────────────────────────────────────────

test('two arms — the second finds a live lock and exits 0 at once, and the fact is printed once', async () => {
  const stateDir = tempDir();
  const clock = fakeClock();
  const lockPath = inbox.lockPathFor(stateDir, SESSION);
  let appended = false;
  let secondArmDone = false;
  const firstErr = stderrSink();
  const secondErr = stderrSink();
  // The first arm's poll blocks until the second arm has exited, so the interleaving is deterministic
  // (no real-clock race): the lock is provably held while the second arm runs.
  const sleep = async (ms) => {
    clock.advance(ms);
    if (appended) return;
    await waitFor(() => secondArmDone, { label: 'second arm exit' });
    appended = true;
    await inbox.appendInbox(SESSION, DRAIN_TEXT, { stateDir });
  };
  const firstArm = inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: firstErr }, now: clock.now, sleep, deadlineMs: 60_000 });
  await waitFor(() => fs.existsSync(lockPath), { label: 'first arm took the lock' });
  const secondCode = await inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: secondErr }, now: clock.now, sleep, deadlineMs: 60_000 });
  secondArmDone = true;
  assert.strictEqual(secondCode, 0, 'the second arm exits 0 at once');
  assert.strictEqual(secondErr.text(), '', 'and says nothing');
  assert.strictEqual(await firstArm, 2, 'the one watcher delivers the fact');
  assert.strictEqual(firstErr.text(), `${DRAIN_TEXT}\n`);
  assert.strictEqual(fs.existsSync(lockPath), false, 'the lock is released when the watcher exits');
});

test('a stale lock (deadline passed) is replaced rather than blocking the new watcher', async () => {
  const stateDir = tempDir();
  const clock = fakeClock();
  writeLock(stateDir, SESSION, { pid: 4194303, deadlineAtMs: clock.now() - 1 });
  await inbox.appendInbox(SESSION, DRAIN_TEXT, { stateDir });
  const err = stderrSink();
  const code = await inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: err }, now: clock.now, sleep: clock.sleep });
  assert.strictEqual(code, 2);
  assert.strictEqual(err.text(), `${DRAIN_TEXT}\n`);
});

// ─── The Stop / SessionStart rows reuse THIS entry point ───────────────────────
// The preset now arms lib/session-inbox-watch.js on Stop and SessionStart too (lib/agent-presets.js),
// not only PostToolUse. Both rows dispatch to the same runInboxWatch, so its two load-bearing
// contracts are pinned here, independent of the triggering event: a live lock wins (one watcher per
// session), and an unread record with no live lock exits 2 with the text on stderr.
test('the Stop/SessionStart arms reuse this entry point — a live lock exits 0; an unread record exits 2', async () => {
  const stateDir = tempDir();
  const clock = fakeClock();
  // (a) a live lock is held (by another arm): this arm exits 0 at once and says nothing. The lock's
  // deadline is measured on the SAME injected clock the watcher compares against, not the wall clock.
  writeLock(stateDir, SESSION, { deadlineAtMs: clock.now() + 60_000 });
  const held = stderrSink();
  assert.strictEqual(await inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: held }, now: clock.now, sleep: clock.sleep }), 0);
  assert.strictEqual(held.text(), '');
  // (b) the lock is stale (its deadline has passed) and one record is unread: the text reaches
  // stderr and the exit is 2.
  writeLock(stateDir, SESSION, { deadlineAtMs: clock.now() - 1 });
  await inbox.appendInbox(SESSION, DRAIN_TEXT, { stateDir });
  const err = stderrSink();
  assert.strictEqual(await inbox.runInboxWatch({ sessionId: SESSION, stateDir, io: { stderr: err }, now: clock.now, sleep: clock.sleep }), 2);
  assert.strictEqual(err.text(), `${DRAIN_TEXT}\n`);
});

test('the watcher releases its lock and exits 0 at its own deadline', async () => {
  const stateDir = tempDir();
  const clock = fakeClock();
  const code = await inbox.runInboxWatch({
    sessionId: SESSION, stateDir, io: { stderr: stderrSink() }, now: clock.now, sleep: clock.sleep, deadlineMs: 6_000,
  });
  assert.strictEqual(code, 0, 'nothing to say at the deadline');
  assert.strictEqual(fs.existsSync(inbox.lockPathFor(stateDir, SESSION)), false, 'the lock never outlives the watcher');
});

test('a call with no session id says nothing (exit 0) and takes no lock', async () => {
  const stateDir = tempDir();
  const clock = fakeClock();
  assert.strictEqual(await inbox.runInboxWatch({ sessionId: '', stateDir, io: { stderr: stderrSink() }, now: clock.now, sleep: clock.sleep }), 0);
  assert.strictEqual(fs.existsSync(inbox.watchRootFor(stateDir)), false, 'nothing was created for an empty session id');
});

// ─── inboxWatchLive directly ──────────────────────────────────────────────────────────────────

test('inboxWatchLive: lock + live pid + a deadline ahead is live; no lock, a passed deadline, or a gone pid is not', async () => {
  const stateDir = tempDir();
  const clock = fakeClock();
  assert.strictEqual(await inbox.inboxWatchLive(SESSION, { stateDir, now: clock.now }), false, 'no lock');
  writeLock(stateDir, SESSION, { deadlineAtMs: clock.now() + 1000 });
  assert.strictEqual(await inbox.inboxWatchLive(SESSION, { stateDir, now: clock.now }), true);
  clock.advance(1000);
  assert.strictEqual(await inbox.inboxWatchLive(SESSION, { stateDir, now: clock.now }), false, 'deadline passed');
  writeLock(stateDir, SESSION, { pid: 4194303, deadlineAtMs: clock.now() + 60_000 });
  assert.strictEqual(await inbox.inboxWatchLive(SESSION, { stateDir, now: clock.now }), false, 'pid gone');
});

test('state paths stay inside the state dir even for an id with path characters', async () => {
  const stateDir = tempDir();
  const evil = '../../etc/passwd';
  const file = inbox.inboxPathFor(stateDir, evil);
  assert.strictEqual(path.dirname(file), inbox.watchRootFor(stateDir));
  assert.ok(path.resolve(file).startsWith(`${path.resolve(inbox.watchRootFor(stateDir))}${path.sep}`), 'the file stays under the state dir');
});

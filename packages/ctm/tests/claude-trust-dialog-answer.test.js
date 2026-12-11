'use strict';
//
// `_maybeAnswerClaudeFolderTrust` (server/parts/13-remote-terminal.js), sliced out of the
// composed server source and run in a vm sandbox with a fake `_writeLifecyclePty` and scripted
// viewport reads, writes EXACTLY ['\x1b[B','\r'] on the real before-Down/after-Down fixture
// pair; when the second read still shows the caret on cancel it writes ['\x1b[B'] and returns
// `refused:caret_unknown`; a second call in the same (generation, fingerprint) writes nothing.
// The keystroke-allowlist meta-test — every registered policy answerer may write only
// '\x1b[B' (Down) and '\r' (Enter), and every '\r' write must be preceded by a confirm-caret
// check. It is driven by the answerer registry exported from lib/claude-trust-dialog.js.
//
// Test hygiene: no process.env writes, no DB, no server, no ports (vm sandbox; the real keystroke
// bytes are recorded, never handed to a PTY).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const envFlags = require('../lib/env-flags');
const claudeTrustDialog = require('../lib/claude-trust-dialog');
// The keystroke-allowlist registry
// MOVED to the ONE policy table, lib/blocking-screen-policy.js#POLICY_ANSWERERS, together with every
// row's own allowlist. This file reads it from there; lib/claude-trust-dialog.js no longer exports it.
const blockingScreenPolicy = require('../lib/blocking-screen-policy');

const FIXTURES = path.join(__dirname, 'fixtures', 'claude-trust-dialog');
const BEFORE_DOWN = fs.readFileSync(path.join(FIXTURES, 'before-down.txt'), 'utf8'); // caret on CANCEL
const AFTER_DOWN = fs.readFileSync(path.join(FIXTURES, 'after-down.txt'), 'utf8');   // caret on CONFIRM
const FIXTURE_PATH = '/tmp/fixture-repo';
// A settled composer: no trust dialog (the post-answer screen).
const COMPOSER = ['', ' > try "how do I log an error?"', '', ' ? for shortcuts'].join('\n');

const ANSWERER = '_maybeAnswerClaudeFolderTrust';
// The composed logical server source — the same view every wait-screen sandbox slices.
const SERVER_SRC = readLogicalSource(path.resolve(__dirname, '..', 'server.js'));
// The answerer's timing constants live in its own part file (the composed logical view hoists pure
// consts out of the statement stream), so the sandbox is bound from where they are written.
const PART_SRC = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '13-remote-terminal.js'), 'utf8');
function partConst(name) {
  const m = new RegExp(`const ${name} = (\\d+);`).exec(PART_SRC);
  assert.ok(m, `${name} must be declared in server/parts/13-remote-terminal.js`);
  return Number(m[1]);
}
const TRUST_INPUT_REFUSAL_MS = partConst('TRUST_INPUT_REFUSAL_MS');
const TRUST_CARET_SETTLE_MS = partConst('TRUST_CARET_SETTLE_MS');
const TRUST_CARET_POLL_MS = partConst('TRUST_CARET_POLL_MS');
const TRUST_CARET_MAX_READS = partConst('TRUST_CARET_MAX_READS');
const TRUST_ANSWER_MAX_SEQUENCES = partConst('TRUST_ANSWER_MAX_SEQUENCES');
const TRUST_ANSWER_VERIFY_MS = partConst('TRUST_ANSWER_VERIFY_MS');
const TRUST_ANSWER_VERIFY_POLL_MS = partConst('TRUST_ANSWER_VERIFY_POLL_MS');
const TRUST_ANSWER_VERIFY_MAX_READS = partConst('TRUST_ANSWER_VERIFY_MAX_READS');

// The sandbox binds the REAL pure module, with only the filesystem-touching dir helper stubbed (the
// answerer calls it with no deps, so left real it would stat the fixture path and shell out to git).
function trustModule() {
  return { ...claudeTrustDialog, trustedDirsForSession: () => [FIXTURE_PATH] };
}

function loadAnswerer(overrides = {}) {
  const writes = [];
  const logs = [];
  const reads = { queue: [BEFORE_DOWN], seen: 0 };
  const ctx = {
    console: { log: (line) => logs.push(String(line)) },
    flags: { boolFlag: () => true },
    sessions: new Map(),
    reads,
    os: { homedir: () => '/home/example' },
    claudeTrustDialog: trustModule(),
    _isLiveTerminalSession: (s) => !!(s && s.ptyProcess && s.status !== 'exited'),
    _remoteTerminalAgentType: (s) => (s && s.agentType) || '',
    _terminalProcessGeneration: (s) => Number((s && s._launchPlanGeneration) || 0),
    _getHeadlessViewportRead: async () => {
      reads.seen += 1;
      const text = reads.queue.length > 1 ? reads.queue.shift() : reads.queue[0];
      return { ok: true, text };
    },
    _writeLifecyclePty: (session, data, source) => { writes.push({ data, source }); return { posted: true, inputSeq: writes.length }; },
    TRUST_INPUT_REFUSAL_MS,
    TRUST_CARET_SETTLE_MS,
    TRUST_CARET_POLL_MS,
    TRUST_CARET_MAX_READS,
    TRUST_ANSWER_MAX_SEQUENCES,
    TRUST_ANSWER_VERIFY_MS,
    TRUST_ANSWER_VERIFY_POLL_MS,
    TRUST_ANSWER_VERIFY_MAX_READS,
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    String, Date, Promise, Math, JSON,
    ...overrides,
  };
  vm.runInNewContext(`${extractFunctionSource(SERVER_SRC, ANSWERER, { kind: 'function' }).text}\nthis._fn = ${ANSWERER};`, ctx);
  return { fn: ctx._fn, ctx, writes, logs, reads };
}

function makeSession(overrides = {}) {
  return {
    id: 's1abcdefgh', status: 'running', agentType: 'claude', _providerId: 'claude-code',
    _launchPlanGeneration: 7, cwd: FIXTURE_PATH, args: [], ptyProcess: { write() { return true; } },
    ...overrides,
  };
}

// ── the scripted PTY sequence ─────────────────────────────────────────────────────────────
test('happy path writes exactly [Down, Enter] and returns answered', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  ctx.reads.queue = [BEFORE_DOWN, AFTER_DOWN, COMPOSER];
  ctx._getHeadlessViewportRead = async () => ({ ok: true, text: ctx.reads.queue.length > 1 ? ctx.reads.queue.shift() : ctx.reads.queue[0] });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  const outcome = await fn(session, BEFORE_DOWN);
  assert.equal(outcome, 'answered');
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B', '\r']);
  assert.deepEqual(writes.map((w) => w.source), ['claude-trust-dialog-down', 'claude-trust-dialog-confirm']);
  assert.equal(writes.some((w) => w.data.includes('\x1b') && w.data !== '\x1b[B'), false, 'Esc is never sent');
  assert.equal(session._blockingScreenPolicyFailed, undefined, 'a clean answer marks no policy failure');
});

test('caret already on confirm in the first read writes only [Enter]', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  ctx.reads.queue = [AFTER_DOWN, COMPOSER];
  ctx._getHeadlessViewportRead = async () => ({ ok: true, text: ctx.reads.queue.length > 1 ? ctx.reads.queue.shift() : ctx.reads.queue[0] });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  // The screen argument already shows the caret on confirm; the fresh read agrees.
  const outcome = await fn(session, AFTER_DOWN);
  assert.equal(outcome, 'answered');
  assert.deepEqual(writes.map((w) => w.data), ['\r']);
});

test('when the second read still shows the caret on cancel, writes are [Down] and the outcome is refused:caret_unknown', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  ctx.reads.queue = [BEFORE_DOWN, BEFORE_DOWN]; // read1 and read2 both keep the caret on cancel
  ctx._getHeadlessViewportRead = async () => ({ ok: true, text: ctx.reads.queue.length > 1 ? ctx.reads.queue.shift() : ctx.reads.queue[0] });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  const outcome = await fn(session, BEFORE_DOWN);
  assert.equal(outcome, 'refused:caret_unknown');
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B']);
  // Field compare (not deepStrictEqual): the object is built in the vm realm, so its prototype differs.
  assert.equal(session._blockingScreenPolicyFailed.kind, 'folder_trust');
  assert.equal(session._blockingScreenPolicyFailed.reason, 'caret_unknown');
  assert.equal(typeof session._blockingScreenPolicyFailed.at, 'number');
});

test('a second call in the same (generation, fingerprint) writes nothing', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  ctx.reads.queue = [BEFORE_DOWN, AFTER_DOWN, COMPOSER];
  ctx._getHeadlessViewportRead = async () => ({ ok: true, text: ctx.reads.queue.length > 1 ? ctx.reads.queue.shift() : ctx.reads.queue[0] });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  assert.equal(await fn(session, BEFORE_DOWN), 'answered');
  const after = writes.length;
  assert.equal(await fn(session, BEFORE_DOWN), null, 'the fence answers at most once per (gen, fingerprint)');
  assert.equal(writes.length, after, 'no further write');
  // A NEW process generation is a fresh dialog and is answered again.
  session._launchPlanGeneration = 8;
  ctx.reads.queue = [BEFORE_DOWN, AFTER_DOWN, COMPOSER];
  assert.equal(await fn(session, BEFORE_DOWN), 'answered');
  assert.equal(writes.length, after + 2);
});

test('an unverified answer marks policy_failed and returns unverified', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  // read1=before, read2=after (confirm), then EVERY verification read still shows the dialog.
  ctx.reads.queue = [BEFORE_DOWN, AFTER_DOWN, BEFORE_DOWN];
  ctx._getHeadlessViewportRead = async () => ({ ok: true, text: ctx.reads.queue.length > 1 ? ctx.reads.queue.shift() : ctx.reads.queue[0] });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  const outcome = await fn(session, BEFORE_DOWN);
  assert.equal(outcome, 'unverified');
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B', '\r']);
  assert.equal(session._blockingScreenPolicyFailed.kind, 'folder_trust');
  assert.equal(session._blockingScreenPolicyFailed.reason, 'dialog_still_shown');
});

test('a clean answer in a NEW generation clears a stale policy-failure marker', async () => {
  const { fn, ctx } = loadAnswerer();
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  // Generation 7 refuses (the caret never leaves cancel) and marks the policy failure.
  ctx.reads.queue = [BEFORE_DOWN, BEFORE_DOWN];
  assert.equal(await fn(session, BEFORE_DOWN), 'refused:caret_unknown');
  assert.equal(session._blockingScreenPolicyFailed.reason, 'caret_unknown');
  // A replacement process generation shows the dialog again and is answered cleanly.
  session._launchPlanGeneration = 8;
  ctx.reads.queue = [BEFORE_DOWN, AFTER_DOWN, COMPOSER];
  assert.equal(await fn(session, BEFORE_DOWN), 'answered');
  assert.equal(session._blockingScreenPolicyFailed, undefined, 'a clean answer clears the stale marker');
});

test('a path outside the trusted dirs refuses with NO write', async () => {
  const { fn, ctx, writes } = loadAnswerer({ claudeTrustDialog: { ...claudeTrustDialog, trustedDirsForSession: () => ['/somewhere/else'] } });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  const outcome = await fn(session, BEFORE_DOWN);
  assert.equal(outcome, 'refused:path_not_trusted');
  assert.deepEqual(writes, []);
});

test('no write when CTM_CLAUDE_TRUST_DIALOG_ANSWER is off', async () => {
  const { fn, ctx, writes } = loadAnswerer({ flags: { boolFlag: () => false } });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  assert.equal(await fn(session, BEFORE_DOWN), null);
  assert.deepEqual(writes, []);
});

test('no write for a non-Claude provider or an exited session', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  const codex = makeSession({ agentType: 'codex' });
  ctx.sessions.set(codex.id, codex);
  assert.equal(await fn(codex, BEFORE_DOWN), null);
  const dead = makeSession({ status: 'exited' });
  ctx.sessions.set(dead.id, dead);
  assert.equal(await fn(dead, BEFORE_DOWN), null);
  assert.deepEqual(writes, []);
});

test('no write when the fresh read moved on to a different fingerprint', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  ctx.reads.queue = [COMPOSER]; // the dialog is gone by the time we re-read
  ctx._getHeadlessViewportRead = async () => ({ ok: true, text: ctx.reads.queue[0] });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  assert.equal(await fn(session, BEFORE_DOWN), null);
  assert.deepEqual(writes, []);
  assert.equal(session._trustDialogAnsweredKey, undefined, 'a refused fresh read spends no fence');
});

test('the log names session prefix, generation, variant and outcome — never the path', async () => {
  const { fn, ctx, logs } = loadAnswerer();
  ctx.reads.queue = [BEFORE_DOWN, AFTER_DOWN, COMPOSER];
  ctx._getHeadlessViewportRead = async () => ({ ok: true, text: ctx.reads.queue.length > 1 ? ctx.reads.queue.shift() : ctx.reads.queue[0] });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  await fn(session, BEFORE_DOWN);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[claude-trust-dialog] session=s1abcdef gen=7 variant=folder outcome=answered ms=\d+$/);
  assert.equal(logs[0].includes(FIXTURE_PATH), false, 'the path is never logged');
});

test('a failed write (posted:false) is refused and marks the policy failure', async () => {
  const { fn, ctx } = loadAnswerer({ _writeLifecyclePty: () => ({ posted: false }) });
  ctx.reads.queue = [BEFORE_DOWN, AFTER_DOWN, COMPOSER];
  ctx._getHeadlessViewportRead = async () => ({ ok: true, text: ctx.reads.queue.length > 1 ? ctx.reads.queue.shift() : ctx.reads.queue[0] });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  assert.equal(await fn(session, BEFORE_DOWN), 'refused:write_failed');
  assert.equal(session._blockingScreenPolicyFailed.reason, 'write_failed');
});

// ── guards: concurrency and settlement ───────────────────────────────────────────────────────
// The (generation, fingerprint) key for the fixture dialog in generation 7 (makeSession's default).
const HIT = claudeTrustDialog.detectClaudeFolderTrustDialog(BEFORE_DOWN);
const KEY = `7:${HIT.fingerprint}`;
/** Let every queued microtask/continuation run (the sandbox shares this realm's event loop). */
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('a second overlapping call is a no-op — exactly one Down and one Enter', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  // Every read parks on a deferred promise, so the test drives the interleaving step by step.
  const pending = [];
  ctx._getHeadlessViewportRead = () => new Promise((resolve) => { pending.push(resolve); });
  // A parks on its first read; B arrives while A is MID-SEQUENCE (the async fence is not yet committed).
  const a = fn(session, BEFORE_DOWN);
  const b = fn(session, BEFORE_DOWN);
  assert.equal(await b, null, 'a second call while one is in flight returns null');
  await flush(); // A reaches its first read only after the input-refusal wait
  assert.equal(pending.length, 1, 'A is parked on exactly one read');
  assert.equal(session._trustDialogAnswerInFlight, KEY, 'the guard covers the whole sequence');
  assert.deepEqual(writes, [], 'B wrote nothing');
  pending.shift()({ ok: true, text: BEFORE_DOWN }); // read1: dialog unchanged → A types Down
  await flush();
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B']);
  pending.shift()({ ok: true, text: AFTER_DOWN }); // caret settled on confirm → A types Enter
  await flush();
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B', '\r']);
  pending.shift()({ ok: true, text: COMPOSER }); // verify: the dialog is gone
  assert.equal(await a, 'answered');
  // The interleaving hazard: a second Down here would wrap the caret back onto "No, exit" and the
  // Enter would EXIT Claude instead of trusting the folder.
  assert.equal(writes.filter((w) => w.data === '\x1b[B').length, 1, 'exactly one Down');
  assert.equal(writes.filter((w) => w.data === '\r').length, 1, 'exactly one Enter');
  assert.equal(session._trustDialogAnswerInFlight, undefined, 'the guard is cleared in finally');
  // The fence now answers for this (generation, fingerprint).
  assert.equal(await fn(session, BEFORE_DOWN), null);
  assert.equal(writes.length, 2);
});

test('a refused dialog settles once — one log line, one `at`, one trustedDirs lookup', async () => {
  let lookups = 0;
  const { fn, ctx, logs } = loadAnswerer({
    claudeTrustDialog: {
      ...claudeTrustDialog,
      trustedDirsForSession: () => { lookups += 1; return ['/somewhere/else']; },
    },
  });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  assert.equal(await fn(session, BEFORE_DOWN), 'refused:path_not_trusted');
  const at = session._blockingScreenPolicyFailed.at;
  assert.equal(typeof at, 'number');
  // Three reconcile ticks on the SAME foreign-folder screen settle once.
  assert.equal(await fn(session, BEFORE_DOWN), null);
  assert.equal(await fn(session, BEFORE_DOWN), null);
  assert.equal(logs.length, 1, 'the refusal logs once per (generation, fingerprint)');
  assert.equal(lookups, 1, 'the refusal does not re-run the trusted-dir probe every tick');
  assert.equal(session._blockingScreenPolicyFailed.reason, 'path_not_trusted');
  assert.equal(session._blockingScreenPolicyFailed.at, at, '`at` keeps the first refusal');
  assert.equal(session._trustDialogAnsweredKey, KEY, 'the fence is committed on refusal');
  assert.equal(session._trustDialogAnswerInFlight, undefined, 'the guard is cleared on the refusal path');
});

test('a failed post-Enter read is not "gone" — the outcome is unverified', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  let reads = 0;
  ctx._getHeadlessViewportRead = async () => {
    reads += 1;
    if (reads === 1) return { ok: true, text: BEFORE_DOWN };
    if (reads === 2) return { ok: true, text: AFTER_DOWN };
    return { ok: false }; // every verification read fails
  };
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  const outcome = await fn(session, BEFORE_DOWN);
  assert.equal(outcome, 'unverified', 'a failed read is not evidence the dialog closed');
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B', '\r']);
  assert.equal(session._blockingScreenPolicyFailed.kind, 'folder_trust');
  assert.equal(session._blockingScreenPolicyFailed.reason, 'dialog_still_shown');
  assert.equal(reads, 2 + 20, 'the verify loop spends its whole read cap');
});

test('a failed verify read does not END the loop — a later ok "gone" read still answers', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  let reads = 0;
  ctx._getHeadlessViewportRead = async () => {
    reads += 1;
    if (reads === 1) return { ok: true, text: BEFORE_DOWN };
    if (reads === 2) return { ok: true, text: AFTER_DOWN };
    if (reads <= 5) return { ok: false };
    return { ok: true, text: COMPOSER };
  };
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  assert.equal(await fn(session, BEFORE_DOWN), 'answered');
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B', '\r']);
  assert.equal(reads, 6, 'it kept polling past the failed reads');
  assert.equal(session._blockingScreenPolicyFailed, undefined);
});

// ── the timing the dev-instance proof measured ───────────────────────────
// A read of the frame the mirror ALREADY holds (~1 ms) is what failed the proof: the caret repaint
// after Down lands 26 ms..2.5 s later. These tests drive that gap with the REAL fixtures.
const SCRIPT = [BEFORE_DOWN, BEFORE_DOWN, BEFORE_DOWN, AFTER_DOWN, COMPOSER];

test('the pre-Down frame for the first two post-Down reads still answers (one Down, one Enter)', async () => {
  // THE REGRESSION: reads 2 and 3 (post-Down) still show the caret on cancel — the single bounded
  // re-read of the first cut settled `refused:caret_unknown` here and stranded the session.
  const { fn, ctx, writes } = loadAnswerer();
  ctx.reads.queue = [...SCRIPT];
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  assert.equal(await fn(session, BEFORE_DOWN), 'answered');
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B', '\r'], 'exactly one Down and one Enter');
  assert.equal(session._blockingScreenPolicyFailed, undefined);
  assert.equal(session._trustDialogAnsweredKey, KEY);
});

test('a swallowed Down spends no fence — the next tick sends one more Down and answers', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  ctx.reads.queue = [BEFORE_DOWN, BEFORE_DOWN]; // read1 and every poll: the caret never moves
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  assert.equal(await fn(session, BEFORE_DOWN), 'refused:caret_unknown');
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B'], 'one Down per sequence');
  assert.equal(session._trustDialogAnsweredKey, undefined, 'a swallowed Down spends no fence');
  assert.equal(session._blockingScreenPolicyFailed.kind, 'folder_trust');
  assert.equal(session._blockingScreenPolicyFailed.reason, 'caret_unknown');
  // The next tick: the caret has moved by now, so this sequence is answered.
  ctx.reads.queue = [BEFORE_DOWN, AFTER_DOWN, COMPOSER];
  assert.equal(await fn(session, BEFORE_DOWN), 'answered');
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B', '\x1b[B', '\r']);
  assert.equal(session._blockingScreenPolicyFailed, undefined, 'a clean answer clears the marker');
  // A third sequence is never started: the fence answers for this (generation, fingerprint).
  assert.equal(await fn(session, BEFORE_DOWN), null);
  assert.equal(writes.length, 3);
});

test('with the Down budget spent the fence is committed and no further Down is sent', async () => {
  const { fn, ctx, writes } = loadAnswerer();
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  ctx.reads.queue = [BEFORE_DOWN, BEFORE_DOWN];
  assert.equal(await fn(session, BEFORE_DOWN), 'refused:caret_unknown');       // sequence 1
  assert.equal(await fn(session, BEFORE_DOWN), 'refused:caret_unknown');       // sequence 2
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B', '\x1b[B']);
  assert.equal(session._trustDialogAnsweredKey, undefined, 'the budget is not spent while it lasts');
  // Sequence 3 is never STARTED: the tick that would need it commits the fence instead.
  assert.equal(await fn(session, BEFORE_DOWN), 'refused:caret_unknown');
  assert.equal(writes.length, 2, 'no third Down');
  assert.equal(session._trustDialogAnsweredKey, KEY, 'the budget spent commits the fence');
  assert.equal(await fn(session, BEFORE_DOWN), null);
  assert.equal(writes.length, 2);
});

test('a dialog that disappears after Down is answered_elsewhere — no Enter is written', async () => {
  const { fn, ctx, writes, logs } = loadAnswerer();
  ctx.reads.queue = [BEFORE_DOWN, COMPOSER]; // read1: the dialog; the poll: the composer
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  session._blockingScreenPolicyFailed = { kind: 'folder_trust', reason: 'caret_unknown', at: 1 };
  assert.equal(await fn(session, BEFORE_DOWN), 'answered_elsewhere');
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B'], 'no Enter after someone else answered it');
  assert.equal(session._blockingScreenPolicyFailed, undefined, 'the marker clears');
  assert.equal(session._trustDialogAnsweredKey, KEY);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /outcome=answered_elsewhere/);
});

test('no write happens inside the vendor input-refusal window', async () => {
  const clock = { t: 100000 };
  const sleeps = [];
  const timers = [];
  const { fn, ctx, writes } = loadAnswerer({
    Date: { now: () => clock.t },
    // A manual timer: the test decides when the window elapses (never a real sleep).
    setTimeout: (resolve, ms) => { sleeps.push(ms); timers.push(resolve); return 0; },
  });
  const pending = [];
  ctx._getHeadlessViewportRead = () => new Promise((resolve) => { pending.push(resolve); });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  const answered = fn(session, BEFORE_DOWN); // first sight at t=100000
  await flush();
  assert.equal(session._trustDialogSeen.at, 100000, 'the first sight is recorded on the session');
  assert.equal(pending.length, 1, 'the fresh read comes first');
  assert.deepEqual(sleeps, [], 'and nothing has been waited for yet');
  pending.shift()({ ok: true, text: BEFORE_DOWN }); // read1: the dialog, caret still on cancel
  await flush();
  assert.deepEqual(sleeps, [TRUST_INPUT_REFUSAL_MS], 'the wait is the full window from first sight');
  assert.deepEqual(writes, [], 'nothing may be typed inside the input-refusal window');
  assert.equal(clock.t, 100000, 'the window has not elapsed yet');
  clock.t += TRUST_INPUT_REFUSAL_MS; // the widget will take input now
  timers.shift()();
  await flush();
  assert.deepEqual(writes.map((w) => w.data), ['\x1b[B'], 'the Down lands only after the window');
  assert.deepEqual(sleeps, [TRUST_INPUT_REFUSAL_MS]);
  pending.shift()({ ok: true, text: AFTER_DOWN });
  await flush();
  pending.shift()({ ok: true, text: COMPOSER });
  assert.equal(await answered, 'answered');
});

test('a later sequence on the same dialog waits only the remainder of the window', async () => {
  const clock = { t: 0 };
  const sleeps = [];
  const { fn, ctx } = loadAnswerer({
    Date: { now: () => clock.t },
    setTimeout: (resolve, ms) => { sleeps.push(ms); clock.t += ms; resolve(); return 0; },
  });
  const session = makeSession();
  ctx.sessions.set(session.id, session);
  // The dialog was first seen when the window had already elapsed: no further wait is owed.
  session._trustDialogSeen = { key: KEY, at: -TRUST_INPUT_REFUSAL_MS, sequences: 0 };
  ctx.reads.queue = [AFTER_DOWN, COMPOSER]; // caret already on confirm: no Down, straight to Enter
  assert.equal(await fn(session, BEFORE_DOWN), 'answered');
  assert.deepEqual(sleeps, [], 'a window already served costs no extra wait');
});

// ── The flag + the constants ─────────────────────────────────────────────────────────────────────
const TRUST_FLAG = 'CTM_CLAUDE_TRUST_DIALOG_ANSWER';

test('the flag is registered default-on on lib/env-flags', () => {
  const spec = envFlags.listFlags().find((row) => row.name === TRUST_FLAG);
  assert.ok(spec, `${TRUST_FLAG} must be registered on lib/env-flags`);
  assert.equal(spec.kind, 'bool');
  assert.equal(spec.default, true);
});

test('the flag literal is read at the answerer read site (default ON)', () => {
  const src = extractFunctionSource(SERVER_SRC, ANSWERER, { kind: 'function' }).text;
  assert.match(src, new RegExp(`flags\\.boolFlag\\('${TRUST_FLAG}', true\\)`));
});

test('the timing constants are the ones the proof measured', () => {
  assert.equal(TRUST_ANSWER_VERIFY_MS, 3000);
  assert.equal(TRUST_INPUT_REFUSAL_MS, 600, 'the vendor input-refusal window, with margin');
  assert.equal(TRUST_CARET_SETTLE_MS, 3000, 'the caret repaint landed up to 2529 ms after Down');
  assert.equal(TRUST_CARET_POLL_MS, 100);
  assert.equal(TRUST_CARET_MAX_READS * TRUST_CARET_POLL_MS, TRUST_CARET_SETTLE_MS);
  assert.equal(TRUST_ANSWER_MAX_SEQUENCES, 2);
});

// ── the keystroke-allowlist meta-test ────────────────────────────────────────────────
// Every byte a policy answerer may hand the PTY. Down moves the caret off CANCEL; Enter confirms.
// The registry now carries every policy answerer, and each entry declares its OWN allowlist
// (`writes`) beside the guard its Enter must clear (`enterGuard`) — the auto-mode notice writes only
// '\r' and re-checks the notice FINGERPRINT, never a trust-dialog caret. Esc is still never sent to
// any vendor dialog by policy.
const ALLOWED_WRITES = new Set(['\x1b[B', '\r']);
/** The literal a `\r` write must be preceded by in the same function, per declared `enterGuard`. */
const ENTER_GUARDS = Object.freeze({ confirm: /['"]confirm['"]/, fingerprint: /fingerprint/i });

/** Decode the JS escape text of a single-quoted literal (`\x1b`, `\r`, `\n`, `\\`). */
function decodeLiteral(raw) {
  return raw.replace(/\\(x[0-9a-fA-F]{2}|r|n|t|0|\\)/g, (_, esc) => {
    if (esc === 'r') return '\r';
    if (esc === 'n') return '\n';
    if (esc === 't') return '\t';
    if (esc === '0') return '\0';
    if (esc === '\\') return '\\';
    return String.fromCharCode(parseInt(esc.slice(1), 16));
  });
}

/** Every `_writeLifecyclePty(...)` call in `fnSource`, as { index, bytes } (bytes = the 2nd arg literal, decoded). */
function writeCalls(fnSource) {
  const out = [];
  const re = /_writeLifecyclePty\s*\(([\s\S]*?)\)\s*\.\s*posted/g;
  let m;
  while ((m = re.exec(fnSource))) {
    const literal = /'((?:[^'\\]|\\.)*)'/.exec(m[1]);
    assert.ok(literal, `a _writeLifecyclePty call with no literal byte near index ${m.index}`);
    out.push({ index: m.index, bytes: decodeLiteral(literal[1]), call: m[0] });
  }
  return out;
}

test('every registered policy answerer writes only Down and Enter', () => {
  assert.ok(Array.isArray(blockingScreenPolicy.POLICY_ANSWERERS) && blockingScreenPolicy.POLICY_ANSWERERS.length > 0,
    'the answerer registry must be non-empty');
  for (const answerer of blockingScreenPolicy.POLICY_ANSWERERS) {
    assert.equal(typeof answerer.name, 'string', 'each registry entry names its function');
    const src = extractFunctionSource(SERVER_SRC, answerer.name, { kind: 'function' }).text;
    const calls = writeCalls(src);
    assert.ok(calls.length > 0, `${answerer.name} must write something (else it is not an answerer)`);
    for (const call of calls) {
      assert.ok(ALLOWED_WRITES.has(call.bytes),
        `${answerer.name} writes ${JSON.stringify(call.bytes)} — only \\x1b[B (Down) and \\r (Enter) are allowed`);
    }
  }
});

test('every Enter write is preceded by a confirm-caret check in the same function', () => {
  for (const answerer of blockingScreenPolicy.POLICY_ANSWERERS) {
    const src = extractFunctionSource(SERVER_SRC, answerer.name, { kind: 'function' }).text;
    for (const call of writeCalls(src)) {
      if (call.bytes !== '\r') continue;
      const prefix = src.slice(0, call.index);
      // Each entry declares the guard its Enter must clear — the folder-trust answerer proves the
      // caret is on `confirm`; the auto-mode notice re-checks the notice `fingerprint` on a fresh read.
      const guard = ENTER_GUARDS[answerer.enterGuard];
      assert.ok(guard, `${answerer.name} declares an unknown enterGuard ${JSON.stringify(answerer.enterGuard)}`);
      assert.match(prefix, guard,
        `${answerer.name} writes Enter without a preceding ${answerer.enterGuard} check`);
    }
  }
});

test('the registry is complete for the trust-dialog labels (stale-failure guard)', () => {
  // A new answerer that is NOT added to the registry must fail. Kept on the trust labels here (the
  // Walk's /dialog|notice/ widening was handled separately; lib/blocking-screen-policy.js already
  // carries every registered entry's labels, asserted below).
  const registered = new Set(blockingScreenPolicy.POLICY_ANSWERERS.map((a) => a.name));
  const labels = new Set();
  const allLabels = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.js')) continue;
      const text = fs.readFileSync(full, 'utf8');
      // One call per line: `[^)\n]*` cannot cross the call's own `)`, and `[^'\n]*` keeps the label
      // on its own line (so a lazy span can never wander into a later statement).
      for (const m of text.matchAll(/_writeLifecyclePty\([^)\n]*'([^'\n]*)'/g)) allLabels.add(m[1]);
      for (const m of text.matchAll(/_writeLifecyclePty\([^)\n]*'([^'\n]*trust[^'\n]*)'/g)) labels.add(m[1]);
    }
  };
  walk(path.join(__dirname, '..', 'server'));
  assert.ok(labels.size > 0, 'the walk must find the trust-dialog labels');
  assert.deepEqual([...labels].sort(), ['claude-trust-dialog-confirm', 'claude-trust-dialog-down']);
  // Both labels live in `_maybeAnswerClaudeFolderTrust`, which must be registered.
  assert.ok(registered.has(ANSWERER));
  // Every label an entry DECLARES must still exist as a real `_writeLifecyclePty` call site in
  // server/ — a renamed label would otherwise leave the registry pointing at nothing.
  for (const answerer of blockingScreenPolicy.POLICY_ANSWERERS) {
    for (const label of answerer.labels) {
      assert.ok(allLabels.has(label), `${answerer.name} declares label ${label}, which no server/ call site uses`);
    }
  }
});

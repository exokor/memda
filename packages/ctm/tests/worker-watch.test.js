// The worker rewake watcher.
//
// The whole point of the module is that it blocks for hours and then either prints one line per
// collected terminal fact and exits 2 (wake) or exits 0 silently — so every test here injects the
// clock, the sleep and the two roots. Nothing in this file sleeps on a real clock or touches a real
// session, a real CTM process, or the network.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');

const ww = require('../lib/session-create/worker-watch');
const notices = require('../lib/session-create/worker-notices');

const LEAD = 'df12abcd';
const W1 = 'aa11bb22';
const W2 = 'cc33dd44';

// ─── fixtures ──────────────────────────────────────────────────────────────────────────────────

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

process.on('exit', () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});

/** A terminal sentinel shaped like worker-ledger.js:118 writeTerminalSentinel's body. */
function writeTerminal(reportsDir, workerId, { status = 'report_ready', generation = 1, failure = null, atMs = 1793919909276 } = {}) {
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportsDir, `${workerId}.terminal.json`),
    JSON.stringify({ v: 1, ctm_session_id: workerId, generation, status, failure, report_present: status === 'report_ready', at_ms: atMs }),
  );
}

/** A monotonic fake clock whose sleep advances it, so a bounded poll loop terminates. */
function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, start, sleep: async (ms) => { t += ms; } };
}

/** Run `fn` with process.stderr captured; the hook's contract is "stderr is the message". */
async function captureStderr(fn) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const code = await fn();
    return { code, stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

/** The PostToolUse stdin JSON Claude Code hands the hook for a routed delegate result. */
function delegateStdin(workerId, generation = 1, reportsDir = '/reports') {
  return JSON.stringify({
    hook_event_name: 'PostToolUse',
    session_id: 'provider-session-1',
    tool_name: ww.MCP_DELEGATE_TOOL,
    cwd: '/repo',
    tool_response: JSON.stringify({ ok: true, lane: 'routed', execution_state: 'worker_started', ctm_session_id: workerId, generation, report_path: path.join(reportsDir, `${workerId}.md`) }),
  });
}

// ─── Recognition + one wake ────────────────────────────────────────────────────────────

test('a terminal sentinel for the armed generation wakes once, naming the worker and report path', async () => {
  const reportsDir = tempDir('ctm-ww-reports-');
  const stateDir = tempDir('ctm-ww-state-');
  writeTerminal(reportsDir, W1, { status: 'report_ready', generation: 1 });

  const { code, stderr } = await captureStderr(() => ww.main({
    stdinText: delegateStdin(W1, 1, reportsDir),
    env: { CTM_SESSION_ID: LEAD },
    reportsDir,
    stateDir,
    pollMs: 5,
    deadlineMs: 1000,
  }));

  assert.strictEqual(code, 2);
  assert.match(stderr, new RegExp(`Worker ${W1} report_ready: report `), 'names the worker and the status');
  assert.match(stderr, /the worker has exited; no further wake will come for this generation/, 'says it exited and no further wake is coming');
  assert.ok(stderr.includes(path.join(reportsDir, `${W1}.md`)), 'names the report path');
  assert.match(stderr, /Next: review the report\(s\); no reply is needed for this notice\./);
  assert.ok(ww.isDelivered(LEAD, W1, 1, stateDir), 'the delivered marker was written under the lead lock');
});

test('a refused delegate, a refused resume and an unrelated tool call arm nothing', () => {
  const env = { CTM_SESSION_ID: LEAD };
  const base = { hook_event_name: 'PostToolUse', session_id: 'provider-session-1' };
  assert.strictEqual(ww.parseArm({ ...base, tool_name: ww.MCP_DELEGATE_TOOL, tool_response: JSON.stringify({ ok: false, code: 'route_throttled' }) }, { env }), null, 'a refused delegate');
  assert.strictEqual(ww.parseArm({ ...base, tool_name: ww.MCP_RESUME_TOOL, tool_response: JSON.stringify({ accepted: false, code: 'task_lease_ceiling', message: 'no headroom' }) }, { env }), null, 'a refused resume');
  assert.strictEqual(ww.parseArm({ ...base, tool_name: 'Bash', tool_response: JSON.stringify({ ctm_session_id: W1, generation: 1 }) }, { env }), null, 'an unrelated tool');
  assert.strictEqual(ww.parseArm({ ...base, tool_name: ww.MCP_DELEGATE_TOOL, tool_response: JSON.stringify({ ok: true, ctm_session_id: W1, generation: 1 }) }, { env: {} }), null, 'no CTM lead id');
  assert.deepStrictEqual(
    ww.parseArm({ ...base, tool_name: ww.MCP_RESUME_TOOL, tool_response: JSON.stringify({ accepted: true, ctm_session_id: W1, generation: 3, status: 'working' }) }, { env }),
    { lead: LEAD, workerId: W1, generation: 3 },
    'an accepted resume carries its generation',
  );
});

test('an MCP error result and a structured content-block response behave as documented', () => {
  const env = { CTM_SESSION_ID: LEAD };
  const base = { hook_event_name: 'PostToolUse', tool_name: ww.MCP_DELEGATE_TOOL };
  assert.strictEqual(ww.parseArm({ ...base, tool_response: { content: [{ type: 'text', text: 'Error: launch failed' }], isError: true } }, { env }), null);
  assert.deepStrictEqual(
    ww.parseArm({ ...base, tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, ctm_session_id: W1, generation: 1 }) }] }, { env }),
    { lead: LEAD, workerId: W1, generation: 1 },
    'a content-block response is read as text',
  );
});

// ─── Object-shaped responses ────────────────────────────────────────────────────────────
// The MCP result arrives as a content-block OBJECT; the shared decoder (lib/hook-response-text.js)
// reads the text the tool printed, so the id regexes see real quotes and real newlines. Before
// the local responseText JSON.stringify'd that object, escaping every quote, and the id regex found
// nothing.

test('parseArm reads an object-shaped content-block response (and still the string form)', () => {
  const env = { CTM_SESSION_ID: LEAD };
  const base = { hook_event_name: 'PostToolUse', tool_name: ww.MCP_DELEGATE_TOOL };
  const inner = JSON.stringify({ ok: true, ctm_session_id: W1, generation: 2 });
  assert.deepStrictEqual(
    ww.parseArm({ ...base, tool_response: { content: [{ type: 'text', text: inner }] } }, { env }),
    { lead: LEAD, workerId: W1, generation: 2 },
    'the object content-block response arms, at its own generation',
  );
  assert.deepStrictEqual(
    ww.parseArm({ ...base, tool_response: inner }, { env }),
    { lead: LEAD, workerId: W1, generation: 2 },
    'the string form still arms',
  );
  assert.deepStrictEqual(
    ww.parseArm({ ...base, tool_response: { ok: true, ctm_session_id: W1, generation: 3 } }, { env }),
    { lead: LEAD, workerId: W1, generation: 3 },
    'a top-level structured result arms from its own fields',
  );
  assert.strictEqual(
    ww.parseArm({ ...base, tool_response: { content: [{ type: 'text', text: 'x' }], isError: true } }, { env }),
    null,
    'a structural MCP error arms nothing',
  );
  assert.strictEqual(
    ww.parseArm({ ...base, tool_response: { ok: false, ctm_session_id: W1 } }, { env }),
    null,
    'a structural refusal arms nothing even though it names a worker',
  );
});

// ─── Two workers, one wake ────────────────────────────────────────────────────────────

test('two armed workers turning terminal together produce ONE wake listing both', async () => {
  const reportsDir = tempDir('ctm-ww-reports-');
  const stateDir = tempDir('ctm-ww-state-');
  const pending = [];
  const sleep = () => new Promise((resolve) => { pending.push(resolve); });
  const args = { lead: LEAD, reportsDir, stateDir, now: () => 1_000_000, sleep, pollMs: 5000, deadlineMs: 600_000 };

  // Both watchers park first (each writes its own .armed marker), so both are armed before either
  // sentinel exists — the "finish within the same second" case it coalesces.
  const a = ww.runWorkerWatch({ ...args, workerId: W1, generation: 1 });
  await waitFor(() => pending.length === 1, { label: 'watcher A parked' });
  const b = ww.runWorkerWatch({ ...args, workerId: W2, generation: 1 });
  await waitFor(() => pending.length === 2, { label: 'watcher B parked' });
  assert.ok(fs.existsSync(ww.armedPathFor(stateDir, LEAD, W1)) && fs.existsSync(ww.armedPathFor(stateDir, LEAD, W2)), 'both workers are armed');

  writeTerminal(reportsDir, W1, { status: 'report_ready', generation: 1 });
  writeTerminal(reportsDir, W2, { status: 'failed', generation: 1, failure: { class: 'budget', code: 'ceiling' } });

  const first = await captureStderr(async () => { pending.shift()(); return a; });
  assert.strictEqual(first.code, 2, 'the first watcher to collect wakes');
  assert.ok(first.stderr.includes(W1) && first.stderr.includes(W2), 'one wake carries both facts');
  assert.strictEqual(first.stderr.trimEnd().split('\n').length, 3, 'one line per worker plus the Next line');
  assert.match(first.stderr, new RegExp(`Worker ${W2} failed: report .* — the worker has exited; no further wake will come for this generation — failure budget/ceiling`));

  pending.shift()();
  const second = await b;
  assert.strictEqual(second, 0, 'the second watcher finds nothing left to deliver');
});

// ─── No wake on anything but a terminal fact ───────────────────────────────────────────

test('a sentinel that never appears returns 0 at the deadline', async () => {
  const reportsDir = tempDir('ctm-ww-reports-');
  const stateDir = tempDir('ctm-ww-state-');
  const clock = fakeClock();
  const code = await ww.runWorkerWatch({ lead: LEAD, workerId: W1, generation: 1, reportsDir, stateDir, now: clock.now, sleep: clock.sleep, pollMs: 1000, deadlineMs: 5000 });
  assert.strictEqual(code, 0);
  assert.ok(clock.now() >= clock.start + 5000, 'the loop is bounded by the deadline');
});

test('a sentinel for an older generation, and a non-terminal status, never wake', async () => {
  const reportsDir = tempDir('ctm-ww-reports-');
  const stateDir = tempDir('ctm-ww-state-');
  writeTerminal(reportsDir, W1, { status: 'report_ready', generation: 1 });
  const older = fakeClock();
  assert.strictEqual(
    await ww.runWorkerWatch({ lead: LEAD, workerId: W1, generation: 2, reportsDir, stateDir, now: older.now, sleep: older.sleep, pollMs: 1000, deadlineMs: 3000 }),
    0,
    'a generation-1 sentinel must not satisfy an armed generation 2',
  );

  writeTerminal(reportsDir, W2, { status: 'working', generation: 5 });
  const nonTerminal = fakeClock();
  assert.strictEqual(
    await ww.runWorkerWatch({ lead: LEAD, workerId: W2, generation: 5, reportsDir, stateDir, now: nonTerminal.now, sleep: nonTerminal.sleep, pollMs: 1000, deadlineMs: 3000 }),
    0,
    'a working status is not a terminal fact',
  );
});

// ─── No HTTP ──────────────────────────────────────────────────────────────────────────

test('the module requires no http/https module and calls no fetch', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'worker-watch.js'), 'utf8');
  const code = source.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
  assert.ok(!/require\(\s*['"](node:)?https?['"]\s*\)/.test(code), 'no http/https require');
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest/.test(code), 'no fetch / XHR');
});

// ─── One fact, one delivery ───────────────────────────────────────────────────────────

test('drainNotices skips a terminal receipt the watcher already delivered', async () => {
  notices._resetForTest();
  const reportsDir = tempDir('ctm-ww-reports-');
  const stateDir = tempDir('ctm-ww-state-');
  writeTerminal(reportsDir, W1, { status: 'report_ready', generation: 1 });
  const { code } = await captureStderr(() => ww.runWorkerWatch({ lead: LEAD, workerId: W1, generation: 1, reportsDir, stateDir, pollMs: 1, deadlineMs: 100 }));
  assert.strictEqual(code, 2, 'the watcher delivered W1');

  const receipt = (id) => ({ kind: 'terminal', receipt_id: `r-${id}`, worker_id: id, parent_ctm_session_id: LEAD, generation: 1, at_ms: Date.now(), evidence: { status: 'report_ready' } });
  notices.enqueueNotice(receipt(W1));
  notices.enqueueNotice(receipt(W2));

  const drained = notices.drainNotices(LEAD, { now: Date.now(), stateDir });
  assert.deepStrictEqual(drained.notices.map((n) => n.worker_id), [W2], 'the already-delivered receipt is skipped, the undelivered one is not');
  drained.commit();
  notices._resetForTest();
});

test('isDelivered is generation-scoped, so a resumed worker\'s new terminal still delivers', async () => {
  const reportsDir = tempDir('ctm-ww-reports-');
  const stateDir = tempDir('ctm-ww-state-');
  writeTerminal(reportsDir, W1, { status: 'report_ready', generation: 1 });
  const { code } = await captureStderr(() => ww.runWorkerWatch({ lead: LEAD, workerId: W1, generation: 1, reportsDir, stateDir, pollMs: 1, deadlineMs: 100 }));
  assert.strictEqual(code, 2);
  assert.ok(ww.isDelivered(LEAD, W1, 1, stateDir), 'generation 1 was delivered');
  assert.ok(!ww.isDelivered(LEAD, W1, 2, stateDir), 'generation 2 has not been delivered yet');
  assert.ok(!ww.isDelivered(LEAD, W2, 1, stateDir), 'an unknown worker is never "delivered"');
});

test('a resumed worker (new generation) still wakes — the mark is generation-scoped', async () => {
  const reportsDir = tempDir('ctm-ww-reports-');
  const stateDir = tempDir('ctm-ww-state-');
  writeTerminal(reportsDir, W1, { status: 'report_ready', generation: 1 });
  const first = await captureStderr(() => ww.runWorkerWatch({ lead: LEAD, workerId: W1, generation: 1, reportsDir, stateDir, pollMs: 1, deadlineMs: 100 }));
  assert.strictEqual(first.code, 2);

  // The lead resumes the same worker: a new generation, a new terminal fact.
  writeTerminal(reportsDir, W1, { status: 'failed', generation: 2, failure: { class: 'budget', code: 'ceiling' } });
  const second = await captureStderr(() => ww.runWorkerWatch({ lead: LEAD, workerId: W1, generation: 2, reportsDir, stateDir, pollMs: 1, deadlineMs: 100 }));
  assert.strictEqual(second.code, 2, 'the newer generation is a new fact');
  assert.match(second.stderr, new RegExp(`Worker ${W1} failed`));
  assert.ok(ww.isDelivered(LEAD, W1, 2, stateDir), 'the marker advanced to generation 2');

  // The same generation, re-armed, is never delivered twice.
  const third = await captureStderr(() => ww.runWorkerWatch({ lead: LEAD, workerId: W1, generation: 2, reportsDir, stateDir, pollMs: 1, deadlineMs: 100 }));
  assert.strictEqual(third.code, 0, 'the same generation is not delivered twice');
});

// ─── The Stop nudge never contradicts a wake the watcher owns ─────────────────────────────────────
//
// The lead's Stop hook must not print "the worker is still working and nothing pending will wake
// you" while the wait path answers hook_armed ("End your turn now; the worker-watch hook wakes
// you"). Two contradictory instructions cost one extra full-context model call each. The nudge is
// written by
// lib/session-create/worker-notices.js#stopNudge, whose only suppression was the LEAD-LEVEL
// `leadWakeMode(...) === 'hook'` probe -- dead in production because the ingress Stop path passes no
// wakeDeps (lib/api/ingress.js:996), so leadHarnessType reads '' and the mode degrades to 'wait'.
// The per-worker `.armed` marker the watcher itself writes is the evidence that survives that call
// path, and it is the same conjunction the wait path answers with
// (lib/api/sessions/parts/01-functions.js#hookArmedWait / #hookArmedWholeSet).

/**
 * The `.armed` marker lib/session-create/worker-watch.js#runWorkerWatch writes when it starts.
 * It records the writer's `pid`, and the readers now require a
 * LIVE one (`lead-wake.js#hookArmedForWorker`), so the fixture records this process -- exactly what a
 * watcher running right now would write.
 */
function writeArmedMarker(stateDir, lead, workerId, generation = 1, armedAtMs = 1_000_000) {
  const file = ww.armedPathFor(stateDir, lead, workerId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ generation, armed_at_ms: armedAtMs, pid: process.pid }));
}

/** One live worker, as lib/session-create/worker-ledger.js publishes a `started` receipt. */
function markLive(lead, workerId, generation = 1, atMs = 1000) {
  return notices.markWorkerLive({ kind: 'started', parent_ctm_session_id: lead, worker_id: workerId, generation, at_ms: atMs });
}

test('stopNudge stays silent while every live worker\'s wake is armed for this lead', () => {
  notices._resetForTest();
  const stateDir = tempDir('ctm-ww-nudge-state-');
  const stop = (deps) => notices.stopNudge(LEAD, { backgroundTasks: [], sessionCrons: [], wakeDeps: deps });

  // The delegate's PostToolUse hook armed a watcher for W1: the watcher owns W1's single wake, so the
  // Stop hook must not tell the lead to wait for it. Before this change it answered a nudge (the
  // observed contradiction), because the lead-level probe reads 'wait' on this call path.
  writeArmedMarker(stateDir, LEAD, W1);
  markLive(LEAD, W1);
  assert.strictEqual(stop({ stateDir }), null,
    'every live worker is armed: the watcher wakes the lead, so a "call memda_worker_wait" nudge would contradict it');
  assert.ok(ww.armedPathFor(stateDir, LEAD, W1), 'the evidence is the watcher\'s own marker');

  // A live worker the watcher does NOT hold is still a reason to nudge, and the nudge names it (the
  // armed W1 must not be named as an unwatched worker).
  markLive(LEAD, W2, 1, 2000);
  const mixed = stop({ stateDir });
  assert.ok(mixed, 'one unarmed live worker is still a nudge');
  assert.match(mixed.text, new RegExp(`Delegated worker ${W2} is still working \\(1 live\\)`), mixed.text);
  assert.deepStrictEqual(mixed.workers, [W2], 'the notice names the workers no wake is armed for');

  // No marker at all (a Codex lead, or a hook that never armed one): the nudge is unchanged.
  notices._resetForTest();
  markLive(LEAD, W1);
  const unarmed = stop({ stateDir: tempDir('ctm-ww-nudge-empty-') });
  assert.ok(unarmed, 'without a marker nothing is armed and the lead is still nudged');
  assert.match(unarmed.text, new RegExp(`Delegated worker ${W1} is still working \\(1 live\\)`));
  assert.deepStrictEqual(unarmed.workers, [W1]);
  notices._resetForTest();
});

// ─── A watcher that exits without delivering leaves nothing armed ─────────────────────────────────
//
// The `.armed` marker is the one fact every reader uses as "a wake is coming for this worker"
// (lib/session-create/lead-wake.js#hookArmedForWorker -> the wait's hook_armed answer, and the
// Stop-nudge suppression in lib/session-create/worker-notices.js#stopNudge). A watcher whose worker
// outlives it (its own deadline) never wrote that wake, so the marker it left behind is a promise
// nobody keeps: the Stop nudge stays silent AND the wait answers hook_armed ("End your turn now; the
// worker-watch hook wakes you") for a watcher that is gone: when a watcher hits its own deadline,
// the lead is then both unnudged and unwoken for a still-running worker. Every exit that is
// not a delivered wake unlinks the watcher's own marker.

test('a watcher that exits at its deadline without delivering unlinks its own .armed marker', async () => {
  const reportsDir = tempDir('ctm-ww-reports-');
  const stateDir = tempDir('ctm-ww-state-');
  const armed = ww.armedPathFor(stateDir, LEAD, W1);
  // The sentinel never appears: this watcher exits 0 at its own deadline, having delivered nothing.
  const clock = fakeClock();
  const code = await ww.runWorkerWatch({
    lead: LEAD, workerId: W1, generation: 1, reportsDir, stateDir,
    now: clock.now, sleep: clock.sleep, pollMs: 1000, deadlineMs: 5000,
  });
  assert.strictEqual(code, 0, 'nothing was delivered');
  assert.strictEqual(fs.existsSync(armed), false, 'a watcher that delivered nothing leaves the worker unarmed');

  // The consequence: the Stop nudge speaks again, because no wake is armed for this worker any more.
  notices._resetForTest();
  markLive(LEAD, W1);
  const nudge = notices.stopNudge(LEAD, { backgroundTasks: [], sessionCrons: [], wakeDeps: { stateDir } });
  assert.ok(nudge, 'the watcher is gone, so the lead must be told to wait for this worker itself');
  assert.match(nudge.text, new RegExp(`Delegated worker ${W1} is still working \\(1 live\\)`));
  notices._resetForTest();
});

test('a watcher that delivered keeps its marker, and an older watcher never unlinks a newer generation\'s', async () => {
  const reportsDir = tempDir('ctm-ww-reports-');
  const stateDir = tempDir('ctm-ww-state-');
  const armed = ww.armedPathFor(stateDir, LEAD, W1);
  writeTerminal(reportsDir, W1, { status: 'report_ready', generation: 1 });
  const delivered = await captureStderr(() => ww.runWorkerWatch({ lead: LEAD, workerId: W1, generation: 1, reportsDir, stateDir, pollMs: 1, deadlineMs: 100 }));
  assert.strictEqual(delivered.code, 2, 'the wake did arrive');
  assert.ok(fs.existsSync(armed), 'a delivered wake is not disarmed by the watcher that delivered it');

  // Two watchers of the SAME worker, the newer generation armed while the older one is still parked
  // (a resume re-arms the same worker id): the older watcher's own-deadline exit must not remove the
  // newer watcher's marker -- that marker is the newer wake's only evidence.
  const stateDir2 = tempDir('ctm-ww-state-');
  const reportsDir2 = tempDir('ctm-ww-reports-'); // no sentinel: this watcher parks and never delivers
  let t = 1_000_000;
  const pending = [];
  const sleep = () => new Promise((resolve) => { pending.push(resolve); });
  const older = ww.runWorkerWatch({ lead: LEAD, workerId: W1, generation: 1, reportsDir: reportsDir2, stateDir: stateDir2, now: () => t, sleep, pollMs: 1000, deadlineMs: 5000 });
  await waitFor(() => pending.length === 1, { label: 'the generation-1 watcher parked' });
  writeArmedMarker(stateDir2, LEAD, W1, 2, 2_000_000);
  t += 60_000; // past the generation-1 watcher's own deadline
  pending.shift()();
  assert.strictEqual(await older, 0, 'the generation-1 watcher exits at its deadline');
  assert.strictEqual(fs.existsSync(ww.armedPathFor(stateDir2, LEAD, W1)), true, 'generation 2 is still armed');
  assert.strictEqual(JSON.parse(fs.readFileSync(ww.armedPathFor(stateDir2, LEAD, W1), 'utf8')).generation, 2);
});

// ─── Wake text ───────────────────────────────────────────────────────────────────────────

test('formatWake puts one line per fact (≤400 chars), then the next action', () => {
  const reportsDir = '/tmp/memda-fixture/worker-reports';
  const text = ww.formatWake([
    { workerId: W1, status: 'report_ready', failure: null },
    { workerId: W2, status: 'failed', failure: { class: 'x'.repeat(500), code: 'ceiling' } },
  ], { reportsDir });
  const lines = text.split('\n');
  assert.strictEqual(lines.length, 3);
  assert.strictEqual(lines[0], `Worker ${W1} report_ready: report ${reportsDir}/${W1}.md — the worker has exited; no further wake will come for this generation`);
  assert.ok(lines[1].length <= 400, 'each fact line is capped at 400 chars');
  assert.ok(lines[1].startsWith(`Worker ${W2} failed: report ${reportsDir}/${W2}.md — the worker has exited; no further wake will come for this generation — failure `));
  assert.strictEqual(lines[2], ww.NEXT_LINE);
});

// ── armed-marker liveness — folded in an IIFE so its
// helpers cannot collide with this file's own names; the test-file-count ceiling has no headroom.
(() => {
  'use strict';

  // An
  // `.armed` marker counts as "armed" only while the pid recorded in it is ALIVE.
  //
  // The failure this closes: a watcher killed by SIGTERM/SIGKILL (its lead's process group was parked)
  // never runs its `finally` -> worker-watch.js#disarmArmed, so its `.armed` marker survives it. Every
  // reader of that marker then believes a wake is coming for a worker whose watcher is gone:
  // lead-wake.js#hookArmedForWorker answers the wait with `woke_on:"hook_armed"` ("End your turn now"),
  // and worker-notices.js#stopNudge stays silent because "the watcher owns that wake". Before
  // `hookArmedForWorker` was a bare `existsSync`, so a dead watcher's leftover was indistinguishable
  // from a live one.
  //
  // Everything here is injected: temp dirs for the two roots, a fake clock where the loop must
  // terminate, an injected `isPidAlive`, and a made-up pid. No real watcher process, no real session,
  // no network, and no timer left running.

  const { test } = require('node:test');
  const assert = require('node:assert');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const ww = require('../lib/session-create/worker-watch');
  const leadWake = require('../lib/session-create/lead-wake');
  const notices = require('../lib/session-create/worker-notices');

  const LEAD = '4c1f9a70-2f1c-4c2b-9b3e-0000000000aa';
  const W1 = '4c1f9a70-2f1c-4c2b-9b3e-0000000000bb';
  const W2 = '4c1f9a70-2f1c-4c2b-9b3e-0000000000cc';
  // Made-up pids: the injected `isPidAlive` decides, so neither has to name a real process.
  const LIVE_PID = 4242;
  const DEAD_PID = 9999;

  // ─── fixtures ──────────────────────────────────────────────────────────────────────────────────

  const tempDirs = [];
  function tempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  process.on('exit', () => {
    for (const dir of tempDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
    }
  });

  /** A terminal sentinel shaped like worker-ledger.js#writeTerminalSentinel's body. */
  function writeTerminal(reportsDir, workerId, { status = 'report_ready', generation = 1 } = {}) {
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(
      path.join(reportsDir, `${workerId}.terminal.json`),
      JSON.stringify({ v: 1, ctm_session_id: workerId, generation, status, failure: null, report_present: status === 'report_ready', at_ms: 1793919909276 }),
    );
  }

  /**
   * An `.armed` marker at the exact path `armedPathFor` names, in the shape the watcher writes.
   * `pid` is written only when the caller passes one, so the marker's pre-`pid` shape is expressible.
   */
  function writeArmedMarker(stateDir, lead, workerId, { generation = 1, armedAtMs = 1_000_000, pid } = {}) {
    const file = ww.armedPathFor(stateDir, lead, workerId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const marker = { generation, armed_at_ms: armedAtMs };
    if (pid !== undefined) marker.pid = pid;
    fs.writeFileSync(file, JSON.stringify(marker));
    return file;
  }

  function readArmedMarker(stateDir, lead, workerId) {
    return JSON.parse(fs.readFileSync(ww.armedPathFor(stateDir, lead, workerId), 'utf8'));
  }

  /** A monotonic fake clock whose sleep advances it, so a bounded poll loop terminates. */
  function fakeClock(start = 1_000_000) {
    let t = start;
    return { now: () => t, start, sleep: async (ms) => { t += ms; } };
  }

  /** Run `fn` with process.stderr captured; the watcher's contract is "stderr is the wake". */
  async function captureStderr(fn) {
    const chunks = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    try {
      return { code: await fn(), stderr: chunks.join('') };
    } finally {
      process.stderr.write = original;
    }
  }

  /** The per-worker read under test, with a deterministic liveness answer. */
  function armedFor(lead, workerId, stateDir, isPidAlive) {
    return leadWake.hookArmedForWorker(lead, workerId, { stateDir, isPidAlive });
  }

  // ─── The watcher records its own pid ────────────────────────────────────────────────────

  test('runWorkerWatch writes pid into .armed and still disarms its own marker by generation', async () => {
    const reportsDir = tempDir('ctm-ww-armed-reports-');
    const stateDir = tempDir('ctm-ww-armed-state-');
    writeTerminal(reportsDir, W1, { status: 'report_ready', generation: 1 });

    const { code } = await captureStderr(() => ww.runWorkerWatch({
      lead: LEAD, workerId: W1, generation: 1, reportsDir, stateDir, pollMs: 1, deadlineMs: 100,
    }));
    assert.strictEqual(code, 2, 'the sentinel was already terminal, so the watcher exits at once with a wake');

    const marker = readArmedMarker(stateDir, LEAD, W1);
    assert.strictEqual(marker.pid, process.pid, 'the marker names the process that wrote it');
    assert.strictEqual(marker.generation, 1, 'the generation is still what disarmArmed compares');
    assert.ok(Number.isInteger(marker.armed_at_ms), 'the marker keeps its timestamp');

    // disarmArmed must keep working against the new shape: a watcher that exits at its own deadline
    // without delivering removes exactly its own generation's marker.
    const silentReports = tempDir('ctm-ww-armed-reports-');
    const silentState = tempDir('ctm-ww-armed-state-');
    const clock = fakeClock();
    const silent = await ww.runWorkerWatch({
      lead: LEAD, workerId: W2, generation: 1, reportsDir: silentReports, stateDir: silentState,
      now: clock.now, sleep: clock.sleep, pollMs: 1000, deadlineMs: 5000,
    });
    assert.strictEqual(silent, 0, 'nothing was delivered');
    assert.strictEqual(fs.existsSync(ww.armedPathFor(silentState, LEAD, W2)), false, 'the pid-carrying marker of a watcher that delivered nothing is still removed');
  });

  // ─── Armed means "the recorded pid is alive" ────────────────────────────────────────────

  test('hookArmedForWorker is false for a dead pid, true for a live pid, false for a marker without pid', () => {
    const stateDir = tempDir('ctm-ww-armed-liveness-');
    const isPidAlive = (pid) => pid === LIVE_PID;

    writeArmedMarker(stateDir, LEAD, W1, { pid: DEAD_PID });
    assert.strictEqual(armedFor(LEAD, W1, stateDir, isPidAlive), false,
      'a watcher killed by SIGTERM/SIGKILL leaves a marker whose pid is gone: no wake is coming');

    writeArmedMarker(stateDir, LEAD, W1, { pid: LIVE_PID });
    assert.strictEqual(armedFor(LEAD, W1, stateDir, isPidAlive), true,
      'a live watcher pid is the evidence the wait early-returns on');

    writeArmedMarker(stateDir, LEAD, W1); // the legacy shape: generation + armed_at_ms, no pid
    assert.strictEqual(armedFor(LEAD, W1, stateDir, isPidAlive), false,
      'a marker written before this check carries no pid and is not evidence');
  });

  test('a malformed marker, a non-integer pid, a missing file and a missing worker id are all false', () => {
    const stateDir = tempDir('ctm-ww-armed-malformed-');
    const isPidAlive = () => true;

    const file = writeArmedMarker(stateDir, LEAD, W1, { pid: LIVE_PID });
    fs.writeFileSync(file, '{"generation":1,"pid":');
    assert.strictEqual(armedFor(LEAD, W1, stateDir, isPidAlive), false, 'a half-written marker (renamed into place) is not evidence');

    for (const pid of ['4242', 0, -1, 1.5, null]) {
      writeArmedMarker(stateDir, LEAD, W1, { pid });
      assert.strictEqual(armedFor(LEAD, W1, stateDir, isPidAlive), false, `pid ${JSON.stringify(pid)} is not a process id`);
    }

    assert.strictEqual(armedFor(LEAD, W2, stateDir, isPidAlive), false, 'no marker for this worker -> nothing armed');
    assert.strictEqual(armedFor(LEAD, '', stateDir, isPidAlive), false);
    assert.strictEqual(armedFor('', W1, stateDir, isPidAlive), false);
  });

  test('the default liveness rule is worker-watch.js\'s own pid test, and an injected one wins', () => {
    const stateDir = tempDir('ctm-ww-armed-default-');
    assert.strictEqual(typeof ww.defaultIsPidAlive, 'function', 'the rule is exported for reuse, not restated');
    assert.strictEqual(ww.defaultIsPidAlive(process.pid), true, 'this test process is alive');

    // No `isPidAlive` injected: the module falls back to that rule, so a marker naming THIS process
    // reads armed, and one carrying no pid at all still reads unarmed.
    writeArmedMarker(stateDir, LEAD, W1, { pid: process.pid });
    assert.strictEqual(leadWake.hookArmedForWorker(LEAD, W1, { stateDir }), true);
    writeArmedMarker(stateDir, LEAD, W1);
    assert.strictEqual(leadWake.hookArmedForWorker(LEAD, W1, { stateDir }), false);
  });

  // ─── The Stop nudge is no longer suppressed by a dead watcher's marker ──────────────────

  test('stopNudge names a live worker whose .armed pid is dead (and stays silent while it is alive)', () => {
    const stateDir = tempDir('ctm-ww-armed-nudge-');
    const liveWorker = (workerId, generation = 1, atMs = 1000) => notices.markWorkerLive({
      kind: 'started', parent_ctm_session_id: LEAD, worker_id: workerId, generation, at_ms: atMs,
    });
    const stop = (isPidAlive) => notices.stopNudge(LEAD, {
      backgroundTasks: [], sessionCrons: [], wakeDeps: { stateDir, isPidAlive },
    });

    // The watcher that armed W1 was killed with its lead's process group: the marker is still there,
    // but its pid is gone. The lead is still running that worker, and nothing will wake it -- so the
    // Stop nudge must speak (before this check the leftover marker suppressed it).
    notices._resetForTest();
    writeArmedMarker(stateDir, LEAD, W1, { pid: DEAD_PID });
    liveWorker(W1);
    const nudge = stop((pid) => pid !== DEAD_PID);
    assert.ok(nudge, 'a dead watcher\'s marker is not a wake the nudge would contradict');
    assert.match(nudge.text, new RegExp(`Delegated worker ${W1} is still working \\(1 live\\)`), nudge.text);
    assert.deepStrictEqual(nudge.workers, [W1]);

    // Control: the same marker with a LIVE pid still suppresses the nudge -- the watcher owns that wake.
    notices._resetForTest();
    writeArmedMarker(stateDir, LEAD, W1, { pid: LIVE_PID });
    liveWorker(W1);
    assert.strictEqual(stop((pid) => pid === LIVE_PID), null,
      'a live watcher holds W1\'s wake, so "call memda_worker_wait" would contradict it');

    // ...and the nudge names only the unarmed worker of a mixed set.
    notices._resetForTest();
    writeArmedMarker(stateDir, LEAD, W1, { pid: DEAD_PID });
    writeArmedMarker(stateDir, LEAD, W2, { pid: LIVE_PID });
    liveWorker(W1, 1, 1000);
    liveWorker(W2, 1, 2000);
    const mixed = stop((pid) => pid === LIVE_PID);
    assert.ok(mixed, 'W1\'s wake is not armed by any live watcher');
    assert.deepStrictEqual(mixed.workers, [W1], 'the live-pid worker is not named');
    notices._resetForTest();
  });
})();

// ─── Finalization on a spent allowance ────────────────────────────────────────────────────
//
// A delegated worker whose request allowance ran out is sent ONE finalization request with tools
// off, so a report file it wrote earlier can never be updated after it. The terminal sentinel now
// carries `report_superseded: 'finalization'` (computed by the ONE shared predicate, worker-ledger's
// reportSupersededBy, from runtime.requestBudget + row.generation + the final answer), and the wake
// line says so instead of pointing the lead at the stale file.

const crypto = require('node:crypto');
const { recordTerminal, terminalJournalSettled, reportSupersededBy, lastProviderRequestStartMs } = require('../lib/session-create/worker-ledger');

// A private data dir whose `worker-reports/` is the dir the sentinel and report live in, exactly
// like the real one (terminalPathInDataDir -> <dataDir>/worker-reports/<id>.terminal.json).
function swfWorld() {
  const dataDir = tempDir('ctm-ww-swf-');
  const reportsDir = path.join(dataDir, 'worker-reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  return { dataDir, reportsDir };
}

function writeReport(reportsDir, workerId, text = 'Run in progress') {
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(path.join(reportsDir, `${workerId}.md`), text);
}

function sentinelOf(reportsDir, workerId) {
  return JSON.parse(fs.readFileSync(path.join(reportsDir, `${workerId}.terminal.json`), 'utf8'));
}

// The recordTerminal call markWorkerTerminal makes: `first: true` writes the sentinel + journal.
function terminalArgs(ctmSessionId, dataDir, runtime, generation = 1) {
  return {
    ctmSessionId, first: true, dataDir,
    row: { generation, agent: 'claude' }, recipe: {}, runtime, observer: null,
    terminalStatus: 'report_ready', failure: null, nowMs: Date.now(),
    // A private TMPDIR parent, never /tmp/ctmworkers<uid>.
    workerTmpRoot: { parent: path.join(dataDir, 'tmp-parent') },
  };
}

test('reportSupersededBy is the ONE predicate (finalizing + same generation + an answer)', () => {
  const base = { runtime: { requestBudget: { generation: 3, phase: 'finalizing' } }, generation: 3, reportPresent: true, lastMessagePresent: false, finalText: 'suite EXIT=1' };
  assert.strictEqual(reportSupersededBy(base), 'finalization', 'finalizing at the row generation with a final answer');
  assert.strictEqual(reportSupersededBy({ ...base, reportPresent: false }), null, 'no report file -> nothing to supersede');
  assert.strictEqual(reportSupersededBy({ ...base, runtime: {} }), null, 'no budget snapshot -> not finalized');
  assert.strictEqual(reportSupersededBy({ ...base, runtime: { requestBudget: { generation: 2, phase: 'finalizing' } } }), null, 'an older generation never overrides');
  assert.strictEqual(reportSupersededBy({ ...base, finalText: '   ' }), null, 'empty/whitespace final text is no answer');
  assert.strictEqual(reportSupersededBy({ ...base, lastMessagePresent: true, finalText: '' }), 'finalization', 'a Codex last-message file is an answer on its own');
  assert.strictEqual(reportSupersededBy(undefined), null, 'never throws on missing arguments');
});

// The observed shape: the row's requestBudget is a LAGGING copy of the
// proxy's live snapshot, so at exit (and at the base status read, before the fresher proxy fetch)
// its phase can still be 'working' for a generation that DID finalize (finalizationRequestId 'req-42').
// The request-limit fence then returns null; the mtime rule must still catch it. The finalizing-phase
// case (phase persisted) keeps its own value.
test('the mtime rule supersedes a report the worker did not rewrite in its final turn', () => {
  const finalText = 'suite EXIT=1, 8 not ok';
  const lagging = { runtime: { requestBudget: { generation: 2, phase: 'working' } }, generation: 2, reportPresent: true, lastMessagePresent: false, finalText };
  // Report written BEFORE the generation's last provider request -> superseded by the final answer.
  assert.strictEqual(reportSupersededBy({ ...lagging, reportMtimeMs: 1000, lastRequestStartedAtMs: 2000 }), 'final_answer',
    'a report predating the last provider request is superseded by the final answer');
  // Same-generation finalizing fence still wins with its own value when the phase IS current.
  assert.strictEqual(reportSupersededBy({ runtime: { requestBudget: { generation: 2, phase: 'finalizing' } }, generation: 2, reportPresent: true, finalText, reportMtimeMs: 1000, lastRequestStartedAtMs: 2000 }), 'finalization',
    'the request-limit fence keeps its own value');
  // Report REWRITTEN during the final turn (mtime at/after the request start) -> NOT superseded.
  assert.strictEqual(reportSupersededBy({ ...lagging, reportMtimeMs: 2000, lastRequestStartedAtMs: 2000 }), null, 'mtime == request start is not before it');
  assert.strictEqual(reportSupersededBy({ ...lagging, reportMtimeMs: 2001, lastRequestStartedAtMs: 2000 }), null, 'a report touched in the final turn is not superseded');
  // No answer, no exit, or no timestamps -> the rule is inert (never a false supersede).
  assert.strictEqual(reportSupersededBy({ ...lagging, finalText: '', reportMtimeMs: 1000, lastRequestStartedAtMs: 2000 }), null, 'no final answer -> nothing supersedes the file');
  assert.strictEqual(reportSupersededBy({ ...lagging, reportMtimeMs: 1000, lastRequestStartedAtMs: 2000, exited: false }), null, 'a live worker is never superseded by the mtime rule');
  assert.strictEqual(reportSupersededBy({ ...lagging, reportMtimeMs: null, lastRequestStartedAtMs: 2000 }), null, 'an unknown report mtime cannot fire the rule');
  assert.strictEqual(reportSupersededBy({ ...lagging, reportMtimeMs: 1000, lastRequestStartedAtMs: null }), null, 'an unknown request start cannot fire the rule');
});

test('lastProviderRequestStartMs derives the request start from the row runtime', () => {
  assert.strictEqual(lastProviderRequestStartMs({ requestBudget: { lastRequestStartedAt: 4242 } }), 4242, 'an explicit start wins');
  assert.strictEqual(lastProviderRequestStartMs({ lastActivityAt: 10000, requestBudget: { lastRequest: { durationMs: 250 } } }), 9750, 'else the last activity minus the last request duration');
  assert.strictEqual(lastProviderRequestStartMs({}), null, 'no evidence -> null');
  assert.strictEqual(lastProviderRequestStartMs({ lastActivityAt: 10000 }), null, 'no last request -> null');
  assert.strictEqual(lastProviderRequestStartMs({ requestBudget: { lastRequest: { durationMs: 250 } } }), null, 'no activity -> null');
  assert.strictEqual(lastProviderRequestStartMs(undefined), null, 'never throws');
});

test('the terminal sentinel carries report_superseded, and the wake line names it', async () => {
  const { dataDir, reportsDir } = swfWorld();
  const id = crypto.randomUUID();
  writeReport(reportsDir, id, 'Run in progress');

  // Finalized (budget phase 'finalizing' at generation 2) with a stored final answer.
  recordTerminal(terminalArgs(id, dataDir, { generation: 2, finalText: 'suite EXIT=1, 8 not ok', requestBudget: { generation: 2, phase: 'finalizing' } }, 2));
  await terminalJournalSettled();
  const sentinel = sentinelOf(reportsDir, id);
  assert.strictEqual(sentinel.report_present, true, 'the interim file is still there');
  assert.strictEqual(sentinel.report_superseded, 'finalization', 'the sentinel names the supersede');

  // The watcher's wake line: collectTerminal carries report_superseded into formatWake.
  const wake = ww.formatWake([{ workerId: id, status: 'report_ready', generation: 2, failure: null, reportSuperseded: sentinel.report_superseded }], { reportsDir });
  const line = wake.split('\n')[0];
  assert.strictEqual(line, `Worker ${id} report_ready: exited; its final answer supersedes report ${path.join(reportsDir, `${id}.md`)} — read memda_worker_status`, wake);
});

test('the sentinel names the mtime-rule supersede (final_answer) too', async () => {
  const { dataDir, reportsDir } = swfWorld();
  const id = crypto.randomUUID();
  writeReport(reportsDir, id, 'Run in progress');
  const now = Date.now();

  // The lagging-phase incident shape: phase 'working', but the report predates the last provider
  // request (the file was written in an earlier turn). The sentinel must still name the supersede.
  recordTerminal(terminalArgs(id, dataDir, {
    generation: 2, finalText: 'suite EXIT=1, 8 not ok',
    requestBudget: { generation: 2, phase: 'working', lastRequestStartedAt: now + 10000 },
  }, 2));
  await terminalJournalSettled();
  const sentinel = sentinelOf(reportsDir, id);
  assert.strictEqual(sentinel.report_present, true);
  assert.strictEqual(sentinel.report_superseded, 'final_answer', 'the mtime rule supersedes the stale file');

  const wake = ww.formatWake([{ workerId: id, status: 'report_ready', generation: 2, failure: null, reportSuperseded: sentinel.report_superseded }], { reportsDir });
  // Advisory wording (lead correction): the file is still the report, so the line says "read BOTH".
  assert.strictEqual(wake.split('\n')[0],
    `Worker ${id} report_ready: exited; its final answer is newer than report ${path.join(reportsDir, `${id}.md`)} — read both with memda_worker_status`);

  // Negative: a report REWRITTEN in the final turn (its mtime is after the last request start).
  const id2 = crypto.randomUUID();
  writeReport(reportsDir, id2, 'Run in progress');
  recordTerminal(terminalArgs(id2, dataDir, {
    generation: 2, finalText: 'suite EXIT=1, 8 not ok',
    requestBudget: { generation: 2, phase: 'working', lastRequestStartedAt: now - 60000 },
  }, 2));
  await terminalJournalSettled();
  assert.strictEqual(sentinelOf(reportsDir, id2).report_superseded, null, 'a report touched in the final turn is not superseded');
});

test('without a finalization the sentinel and the wake line say the worker EXITED', async () => {
  const { dataDir, reportsDir } = swfWorld();
  const id = crypto.randomUUID();
  writeReport(reportsDir, id, 'Run in progress');

  const now = Date.now();
  // A clean finisher: no supersede (the file was written in its final turn -- its mtime is at/after
  // the last request start), no failure.
  recordTerminal(terminalArgs(id, dataDir, { generation: 1, finalText: 'suite EXIT=0', lastActivityAt: now, requestBudget: { generation: 1, phase: 'working', lastRequestStartedAt: now - 60000 } }, 1));
  await terminalJournalSettled();
  assert.strictEqual(sentinelOf(reportsDir, id).report_superseded, null, 'no supersede fact -> null');

  const wake = ww.formatWake([{ workerId: id, status: 'report_ready', generation: 1, failure: null, reportSuperseded: null }], { reportsDir });
  const line = wake.split('\n')[0];
  assert.strictEqual(line, `Worker ${id} report_ready: report ${path.join(reportsDir, `${id}.md`)} — the worker has exited; no further wake will come for this generation`, wake);
});

test('every wake line says EXITED and carries the failure detail under the 400-char cap', () => {
  // A failed worker is terminal too: the line names the exit and the failure, capped.
  const items = [
    { workerId: 'w-ok', status: 'report_ready', failure: null, reportSuperseded: null },
    { workerId: 'w-sup', status: 'exited', failure: null, reportSuperseded: 'final_answer' },
    { workerId: 'w-fail', status: 'failed', failure: { class: 'stopped', code: 'worker_lead_stop' }, reportSuperseded: null },
  ];
  const wake = ww.formatWake(items, { reportsDir: '/reports' });
  const lines = wake.split('\n');
  for (const line of lines) assert.ok(line.length <= ww.MAX_LINE, `over cap: ${line}`);
  assert.match(lines[0], /^Worker w-ok report_ready: report \/reports\/w-ok\.md — the worker has exited; no further wake will come for this generation$/);
  assert.match(lines[1], /^Worker w-sup exited: exited; its final answer is newer than report \/reports\/w-sup\.md — read both with memda_worker_status$/);
  assert.match(lines[2], /^Worker w-fail failed: report \/reports\/w-fail\.md — the worker has exited; no further wake will come for this generation — failure stopped\/worker_lead_stop$/);
});

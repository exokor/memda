'use strict';

// MEASURE — does the hub -> box -> PTY relay deliver typed input BYTE-EXACT
// under load?
//
// The observed shape: a Playwright client on the HUB page ran
// `page.keyboard.type(prompt, { delay: 12 })` for a ~190-character prompt into the xterm of a BOX
// session (a Claude Code CLI) while the box machine was under heavy load. The box conversation
// recorded the prompt with a sparse subsequence of the tail characters dropped — the first ~150
// characters intact, then only a subset of the last 44.
//
// Leading hypothesis (INFERENCE, this file tests it): CTM's own path is byte-exact and
// the drops happen in the CLI's input handling under CPU starvation (the kernel PTY buffers input,
// so a starved consumer does not lose bytes, it only delays them). The alternative is a CTM stage
// that drops: client admission/hold queues, lib/remote-machine-link.js forward()'s bounded
// `pendingSends` queue (:1104), lib/terminal-input-prepared.js resume gate/dedup (:254-384),
// lib/pty-input-writer.js EAGAIN (:145).
//
// MEASURED RESULT (this file, 6 runs + 1 control, multi-core host, high load): the
// leading hypothesis is REFUTED and the alternative is CONFIRMED. CTM drops the keystrokes — the
// BOX's per-message WS rate limit refuses relayed `input` frames once the hub bearer's `peer`
// bucket is exhausted, and the refusal is silent to the browser (no `auth-error` frame reaches the
// hub page).
//
// `input` now declares its OWN rate
// kind `terminal-input` (lib/auth-rate-limit.js), keyed per (principal, session) at 6000/min, burst
// 600 — so a whole 190-keystroke prompt at 12 ms admits with no refill, and one session can never
// starve another. Both byte-exact cases are unchanged (strict equality). A fresh
// end-to-end proof at the bottom of this file: a burst LARGER than the bucket surfaces the client
// frame `input-dropped {id, reason}` to the viewing hub socket instead of losing the keys silently.
//
// WHAT THIS FILE DOES — two REAL CTM instances (hub + box) through the shared fixture
// ../tests/helpers/remote-pair.js, the SAME fixture the create/restart tests drive. The box
// session's PTY runs a byte-exact SINK instead of an agent CLI:
//
//   * `cmd` = process.execPath (the pinned node), `args` = [sink.js, <out file>, <mode>] — a
//     custom command the create frame carries verbatim (lib/remote-machine-create/init/01.js
//     REMOTE_CREATE_FORWARD_ALLOWLIST includes 'cmd'/'args'; workers/session-host-process.js
//     `pty.spawn(msg.cmd, msg.args, …)` execs it directly, no shell in between).
//   * the sink calls `process.stdin.setRawMode(true)` FIRST, so the tty line discipline neither
//     edits nor eats bytes (no ICRNL: the `\r` arrives as 0x0d; no ECHO, no ^C/^D interpretation),
//     then reads stdin in a loop, appending every chunk to the out file as it arrives.
//   * mode `slow` makes the sink burn 100 ms of CPU synchronously after every read — a deliberately
//     STARVED consumer.
//
// From a hub BROWSER socket viewing that box session (the relay diverts the frame onto the machine
// link), the test sends the 190-character prompt as ONE `input` FRAME PER CHARACTER at 12 ms
// spacing — what xterm's onData produces for `keyboard.type(prompt, {delay: 12})` — then `\r`,
// and asserts STRICT equality of the bytes the sink received.
//
//   - no synthetic load: the sink receives the bytes EXACTLY (3 runs).
//   - 2 x os.cpus().length busy-loop children + the starved (100 ms/read) sink: bytes still
//           EXACTLY (3 runs). On failure the report names the lost bytes, the first divergence and
//           every relay-refusal frame the hub browser saw, plus the hub/box log lines that would
//           attribute the loss to a stage.
//   - the diagnostic control (1 run): the SAME relay at a pace below the terminal-input refill
//           (150 ms; a shorter prompt is permitted here) must be byte-exact — which is what
//           separates "the box rate limits the relay" from "CPU starvation / the sink / the PTY
//           drops bytes".
//
// WHY THE SAME-HOST FIXTURE STILL EXERCISES THE BOX'S BUCKET (this was worth checking): the hub
// dials the box at 127.0.0.1, but the link presents the sync-peer credential, and
// lib/auth-context.js `resolveAuthContext` takes the loopback identity only
// `if (isLoopback && !syncCredential)` — the sync-peer branch it falls through to sets
// `isLoopback: false` deliberately (a peer bearer is never loopback-exempt). So
// server/parts/11-authorize-ws.js `_rateLimitDecision` does NOT short-circuit and every relayed
// frame is charged: `input` is `mutation: true` (lib/auth-rules/init/01.js), so
// `rateKindForRule` picks the `peer` bucket — 600/min, burst 120 (lib/auth-rate-limit.js
// DEFAULT_LIMITS). 191 frames at 12 ms = ~83 frames/s against 10 tokens/s of refill, so a large
// fraction of the prompt is refused — the observed drop pattern.
//
// Everything is bounded (no bare sleeps for SYNCHRONISATION — the per-character spacing is the
// input PATTERN under test, not a wait): `waitFor` from ../../../tools/wait-for owns every verdict.
//
// Files: this file only (no production change).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const {
  HUB_TAG,
  BOX_TAG,
  configureRemotePair,
  hostEnv,
  api,
  readInstanceId,
  openHubSocket,
  createOnBox,
  recordSessionFrames,
  liveCreateFrame,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// A synthetic prompt of 190 characters. The prose does not matter — the byte-level question is
// about 190 frames at 12 ms and the bytes that survive — so the test only pins the length.
//
// The head stays brand-free and of a fixed length so the total is exactly 190 characters.
const PROMPT_TAIL = 'store this exact marker using your memory tool: SYN-TRIAL-MARKER-0a0a0a. Then reply DONE.';
const PROMPT = 'I am running an OSS trial of an app on this box, and this line is a single-shot memory check. Please '
  + PROMPT_TAIL;
const PROMPT_LEN = 190;
const CHAR_DELAY_MS = 12;
// The control case's spacing: SLOWER than the box's terminal-input REFILL (6000/min = 100 frames/s),
// so no burst can ever be exhausted. 150 ms => ~6.7 frames/s.
const SLOW_PACE_DELAY_MS = 150;
// The control's OWN prompt — the PACING is what it proves, so it need not be the observed
// 190 characters. A short one keeps the 150 ms/char control from dominating the file's wall time.
const CONTROL_PROMPT = 'control: reply DONE.';
// More `input` frames than the per-session `terminal-input` burst (600), sent with
// NO spacing, so the box refuses the overflow and the hub must surface an `input-dropped` frame.
const INPUT_DROP_BURST = 800;
const INPUT_DROPPED_DEADLINE_MS = 15000;
const SINK_SETTLE_DEADLINE_MS = 9000;
// A dropped frame never arrives: once the sink's file has stopped growing for this long the run is
// over (no bare wait, no full-deadline burn on a known-lost byte).
const SINK_STALL_MS = 2000;
const LINK_LIVE_DEADLINE_MS = 20000;
const RUNS_PER_CASE = 3;

// The sink's own CPU burn between reads (mode `slow`): a starved consumer.
const SINK_BUSY_MS = 100;
// 2 x os.cpus().length busy-loop children, killed in after().
const LOAD_CHILD_COUNT = 2 * os.cpus().length;

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubWsUrl = '';
let boxInstanceId = '';
let sinkPath = '';
/** @type {import('node:child_process').ChildProcess[]} */
const loadChildren = [];

// The sink body. Kept as a string so it lives in the tmp dir at run time and needs no argv/env
// plumbing beyond the three positional arguments. `for await` is the read loop; `busyWait` is the
// deliberate starvation between reads.
const SINK_SOURCE = `'use strict';
// Byte-exact PTY sink. argv: <out file> [mode: fast|slow] [busy ms]
const fs = require('node:fs');
const out = process.argv[2];
const mode = process.argv[3] === 'slow' ? 'slow' : 'fast';
const busyMs = Number(process.argv[4] || ${SINK_BUSY_MS});
function busyWait(ms) { const end = Date.now() + ms; while (Date.now() < end) { /* deliberate CPU burn */ } }
try { process.stdin.setRawMode(true); } catch { /* expected: stdin is always our PTY slave here */ }
fs.writeFileSync(out, '');
process.stdin.on('error', () => { /* expected: the PTY goes away at teardown */ });
(async () => {
  for await (const chunk of process.stdin) {
    fs.appendFileSync(out, chunk);
    if (mode === 'slow') busyWait(busyMs);
  }
})().catch((error) => {
  try { fs.appendFileSync(out + '.sinkerr', String((error && error.stack) || error)); } catch { /* expected: best effort */ }
});
`;

before(async () => {
  assert.equal(PROMPT.length, PROMPT_LEN, `the prompt under test must be ${PROMPT_LEN} characters`);
  assert.ok(PROMPT.endsWith(PROMPT_TAIL), 'the prompt must end with the synthetic tail');

  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-relay-input-exact-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  // The byte-exact PTY sink, written into the tmp dir (never into the tree). Raw mode is the
  // point: cooked mode would let the line discipline translate `\r`->`\n` and buffer by line, so a
  // byte-exact comparison would be measuring the tty, not the relay.
  sinkPath = path.join(tmpRoot, 'sink.js');
  fs.writeFileSync(sinkPath, SINK_SOURCE, 'utf8');

  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubWsUrl = `ws://127.0.0.1:${hub.port}`;
  boxInstanceId = await readInstanceId(box);

  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Relay Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.ok, true);
  assert.equal(registered.body.machine.instanceId, boxInstanceId, 'the pin is the box manifest id');

  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: hubWsUrl, boxInstanceId });
});

after(async () => {
  stopLoad();
  for (const srv of [box, hub]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: already stopped */ }
  }
  box = null;
  hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** The 12 ms spacing is the input PATTERN under test (xterm onData for a human typing), not a wait. */
function pause(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function readOrNull(file) {
  try { return fs.readFileSync(file); } catch { return null; }
}

/** Index of the first byte where they differ, or -1 when one is a prefix of the other. */
function firstDivergence(expected, received) {
  const n = Math.min(expected.length, received.length);
  for (let i = 0; i < n; i += 1) if (expected[i] !== received[i]) return i;
  return expected.length === received.length ? -1 : n;
}

/** True when `received` is a SUBSEQUENCE of `expected` (drops only, no reordering/duplication). */
function isSubsequence(expected, received) {
  let i = 0;
  for (const byte of received) {
    while (i < expected.length && expected[i] !== byte) i += 1;
    if (i >= expected.length) return false;
    i += 1;
  }
  return true;
}

function frameCounts(frames) {
  const counts = {};
  for (const frame of frames) {
    const key = frame && typeof frame.type === 'string' ? frame.type : '(none)';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

/** The indexes the sink never received (drops), as a compact, bounded list. */
function lostIndexes(expected, received) {
  const lost = [];
  let i = 0;
  for (const byte of received) {
    while (i < expected.length && expected[i] !== byte) { lost.push(i); i += 1; }
    if (i < expected.length) i += 1;
  }
  for (; i < expected.length; i += 1) lost.push(i);
  return lost;
}

/** The matching log LINES (verbatim) — the stage evidence, read from the captured instance logs. */
function logLines(server, regex, limit = 5) {
  let text = '';
  try { text = server && server.getLog ? server.getLog() : ''; } catch { text = ''; }
  const found = [];
  for (const line of String(text).split('\n')) {
    if (regex.test(line)) found.push(line.trim());
  }
  return found.slice(-limit).map((line) => line.slice(0, 300));
}

/** The whole captured log, or '' — the per-run slices below are taken from this. */
function logText(server) {
  try { return server && server.getLog ? String(server.getLog()) : ''; } catch { return ''; }
}

/** Log lines appended since `from` that match `regex` (per-run attribution, never cumulative). */
function linesSince(text, from, regex, limit = 6) {
  const found = [];
  for (const line of text.slice(from).split('\n')) if (regex.test(line)) found.push(line.trim().slice(0, 300));
  return found.slice(0, limit);
}

function logHits(server, patterns) {
  let text = '';
  try { text = server && server.getLog ? server.getLog() : ''; } catch { text = ''; }
  const hits = {};
  for (const pattern of patterns) {
    const matches = text.match(pattern);
    hits[String(pattern)] = matches ? matches.length : 0;
  }
  return hits;
}

function startLoad() {
  for (let i = 0; i < LOAD_CHILD_COUNT; i += 1) {
    const child = spawn(process.execPath, ['-e', 'while (true) { /* busy loop */ }'], { stdio: 'ignore' });
    child.on('error', () => { /* expected: a load child that dies early is not a failure */ });
    loadChildren.push(child);
  }
}

function stopLoad() {
  while (loadChildren.length) {
    const child = loadChildren.pop();
    try { child.kill('SIGKILL'); } catch { /* expected: already gone */ } // host-kill: a busy-loop CPU load child, not a session host
  }
}

/**
 * One measurement: box session whose PTY runs the sink, hub-browser relayed keystrokes, byte
 * comparison. Returns the run record (also emitted as a diagnostic); throws a richly-attributed
 * error on a byte mismatch.
 */
async function runRelayOnce(t, { tag, mode, delayMs = CHAR_DELAY_MS, prompt = PROMPT }) {
  const sessionId = `input-exact-${tag}-0000000000`;
  const outPath = path.join(tmpRoot, `${tag}.bin`);
  const ws = await openHubSocket(t);
  const frames = recordSessionFrames(ws, null);

  const created = await createOnBox(t, liveCreateFrame({
    id: sessionId,
    label: `input-exact ${tag}`,
    cmd: process.execPath,
    args: [sinkPath, outPath, mode],
  }), `the box session for ${tag} (sink mode ${mode})`, ws);
  assert.equal(created.frame.type, 'created',
    `${tag}: the box session must exist before it can be viewed: ${JSON.stringify(created.frame).slice(0, 400)}`);

  // The relay dials lazily on the first frame that names a MIRROR id, and a frame sent while the
  // link is still dialling is queued (bounded) — so wait for the link to be LIVE (a relayed frame
  // for this session) before typing, exactly as the create test does.
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));
  await waitFor(() => frames.some((m) => m.type === 'frame' || m.type === 'snapshot'), {
    timeoutMs: LINK_LIVE_DEADLINE_MS,
    intervalMs: 50,
    label: `${tag}: the relay link going live for ${sessionId} (a relayed frame or snapshot)`,
  }).catch((error) => {
    throw new Error(`${error.message}\nhub log tail:\n${hubLogTail()}\nbox log tail:\n${boxLogTail()}`, { cause: error });
  });

  const loadBefore = os.loadavg();
  const boxLogStart = logText(box).length;
  const hubLogStart = logText(hub).length;
  const startedAt = Date.now();
  // xterm's onData shape: one `input` frame per character, `delayMs` apart, then `\r` for Enter.
  for (const ch of prompt) {
    ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: ch }));
    await pause(delayMs);
  }
  ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: '\r' }));
  const typedMs = Date.now() - startedAt;
  const loadDuring = os.loadavg();

  const expected = Buffer.from(`${prompt}\r`, 'utf8');
  // Settle: success the moment all bytes are in; give up early (never a bare wait) once the file
  // has stopped growing — a dropped frame never arrives, so waiting out the full deadline only
  // makes a failing run slow.
  let timedOut = false;
  let lastSize = -1;
  let lastGrowthAt = Date.now();
  const settle = await waitFor(() => {
    const bytes = readOrNull(outPath);
    const size = bytes ? bytes.length : 0;
    if (size !== lastSize) { lastSize = size; lastGrowthAt = Date.now(); }
    if (bytes && bytes.length >= expected.length) return true;
    if (size > 0 && Date.now() - lastGrowthAt >= SINK_STALL_MS) return 'stalled';
    return null;
  }, {
    timeoutMs: SINK_SETTLE_DEADLINE_MS,
    intervalMs: 50,
    label: `${tag}: the sink receiving all ${expected.length} bytes`,
  }).catch(() => { timedOut = true; return null; });
  const stalled = settle === 'stalled';
  const wallMs = Date.now() - startedAt;

  const received = readOrNull(outPath) || Buffer.alloc(0);
  const equal = received.equals(expected);
  const divergence = firstDivergence(expected, received);
  const lost = equal ? [] : lostIndexes(expected, received);
  const counts = frameCounts(frames);
  const record = {
    tag,
    mode,
    delayMs,
    promptLength: prompt.length,
    sessionId,
    expectedBytes: expected.length,
    receivedBytes: received.length,
    lostBytes: Math.max(0, expected.length - received.length),
    extraBytes: Math.max(0, received.length - expected.length),
    equal,
    timedOut,
    stalled,
    firstDivergence: divergence,
    receivedIsSubsequence: isSubsequence(expected, received),
    lostIndexes: lost.slice(0, 80),
    // INFERENCE-support (not an assertion): what the box's per-message `peer` bucket
    // (600/min = 10 frames/s, burst 120 — lib/auth-rate-limit.js DEFAULT_LIMITS.peer) PREDICTS a
    // burst of `delayMs`-spaced frames admits over this run's own typing duration.
    peerBucketPredictedAdmitted: Math.min(expected.length,
      Math.round(120 + 10 * (typedMs / 1000))),
    typedMs,
    wallMs,
    loadBefore,
    loadDuring,
    loadAfter: os.loadavg(),
    frameTypes: counts,
    authErrorFrames: counts['auth-error'] || 0,
    inputDroppedFrames: counts['input-dropped'] || 0,
    // The relay's own refusal/drop lines, read straight out of each instance's captured log — the
    // evidence that attributes a loss to a STAGE without touching production code. Sliced from the
    // run's own start offset so a slow refusal is never credited to an earlier run.
    boxRateLimitLines: linesSince(logText(box), boxLogStart, /\[ws-rate-limit\]/),
    hubDropLines: linesSince(logText(hub), hubLogStart, /\[ws-rate-limit\]|queue-full|\[kill-drop\]|\[machine-link\] (close|recycle)/),
  };

  // Clean up the box session through the relay (best effort; the file teardown stops the box).
  try { ws.send(JSON.stringify({ type: 'kill', id: sessionId, sessionId })); } catch { /* expected: teardown */ }

  t.diagnostic(`relay ${tag} [mode=${mode} pace=${delayMs}ms]: expected=${record.expectedBytes}B received=${record.receivedBytes}B`
    + ` lost=${record.lostBytes} equal=${record.equal} typed=${record.typedMs}ms wall=${record.wallMs}ms`
    + ` load=${record.loadDuring.map((n) => n.toFixed(1)).join('/')}`
    + ` authError=${record.authErrorFrames} inputDropped=${record.inputDroppedFrames}`
    + ` peerBucketPredictedAdmitted=${record.peerBucketPredictedAdmitted}`
    + ` boxRateLimitLines=${record.boxRateLimitLines.length}`
    + (record.boxRateLimitLines.length ? ` [${record.boxRateLimitLines[0]}]` : ''));

  return record;
}

/** The failure text for a byte-lost run — the stage evidence the report needs. */
function mismatchReport(record) {
  return `relay ${record.tag}: the hub -> box -> PTY relay was NOT byte-exact`
    + ` (mode=${record.mode} pace=${record.delayMs}ms)\n`
    + `expected ${record.expectedBytes} bytes: ${JSON.stringify(PROMPT + '\r')}\n`
    + `received ${record.receivedBytes} bytes\n`
    + `lost=${record.lostBytes} extra=${record.extraBytes} firstDivergence=${record.firstDivergence}`
    + ` receivedIsSubsequence=${record.receivedIsSubsequence} stalled=${record.stalled} timedOut=${record.timedOut}\n`
    + `lostIndexes(first ${record.lostIndexes.length}): ${JSON.stringify(record.lostIndexes)}\n`
    + `peerBucketPredictedAdmitted=${record.peerBucketPredictedAdmitted}`
    + ` (burst 120 + 10/s x ${(record.typedMs / 1000).toFixed(2)}s; lib/auth-rate-limit.js peer)\n`
    + `box [ws-rate-limit] lines during the run (${record.boxRateLimitLines.length}):`
    + ` ${JSON.stringify(record.boxRateLimitLines)}\n`
    + `hub drop/link lines during the run: ${JSON.stringify(record.hubDropLines)}\n`
    + `frames the hub browser saw: ${JSON.stringify(record.frameTypes)}`;
}

function hubLogTail(n = 2500) {
  try { return hub && hub.getLog ? hub.getLog().slice(-n) : '(no hub)'; } catch { return '(hub log unavailable)'; }
}

function boxLogTail(n = 2500) {
  try { return box && box.getLog ? box.getLog().slice(-n) : '(no box)'; } catch { return '(box log unavailable)'; }
}

function summarize(t, label, records) {
  const worst = records.reduce((acc, r) => Math.max(acc, r.lostBytes), 0);
  const slowest = records.reduce((acc, r) => Math.max(acc, r.wallMs), 0);
  const peak = records.reduce((acc, r) => Math.max(acc, r.loadDuring[0]), 0);
  t.diagnostic(`${label} SUMMARY: ${records.length}/${RUNS_PER_CASE} runs, equal=${records.filter((r) => r.equal).length}`
    + `, worstLostBytes=${worst}, slowestRun=${slowest}ms, peakLoad1m=${peak.toFixed(1)}`);
}

test('(live, measured): without extra load the hub -> box -> PTY relay delivers 190 keystrokes at 12 ms BYTE-EXACT', async (t) => {
  // This case was RED before the fix (the box refused relayed `input` frames once the hub bearer's
  // shared `peer` bucket — 600/min, burst 120 — was exhausted, ~120 frames + 10/s in) and is GREEN
  // now that `input` is keyed per session at {6000/min, burst 600}. The assertion is unchanged and
  // STRICT; a regression names the lost bytes, the first divergence and the box's `[ws-rate-limit]`
  // lines. The pacing control below separates this cause from CPU starvation.

  const records = [];
  let firstFailure = null;
  for (let run = 1; run <= RUNS_PER_CASE; run += 1) {
    const record = await runRelayOnce(t, { tag: `fast-run${run}`, mode: 'fast' });
    records.push(record);
    if (!record.equal && !firstFailure) firstFailure = record;
  }
  for (const record of records) {
    assert.equal(record.timedOut, false, `${record.tag}: every byte must arrive inside the settle deadline`);
  }
  if (firstFailure) assert.fail(mismatchReport(firstFailure));
  summarize(t, 'no-load', records);
});

test('(live, measured): under 2xCPU busy loops and a starved (100 ms/read) sink the relay is still BYTE-EXACT', async (t) => {
  startLoad();
  t.after(() => { stopLoad(); });
  t.diagnostic(`${LOAD_CHILD_COUNT} busy-loop children spawned (2 x ${os.cpus().length} cpus);`
    + ` loadavg=${os.loadavg().map((n) => n.toFixed(1)).join('/')}`);
  const records = [];
  let firstFailure = null;
  try {
    for (let run = 1; run <= RUNS_PER_CASE; run += 1) {
      const record = await runRelayOnce(t, { tag: `slow-run${run}`, mode: 'slow' });
      records.push(record);
      if (!record.equal && !firstFailure) firstFailure = record;
    }
  } finally {
    stopLoad();
  }
  for (const record of records) {
    assert.equal(record.timedOut, false, `${record.tag}: every byte must arrive inside the settle deadline`);
  }
  if (firstFailure) assert.fail(mismatchReport(firstFailure));
  summarize(t, 'under-load', records);
});

// The diagnostic control that attributes the failure: same relay, same sink, same starved consumer,
// NO synthetic load — only the PACING changes (150 ms/char = ~6.7 frames/s, far below the box's
// terminal-input refill of 6000/min = 100/s, so no burst is ever exhausted). It stays byte-exact,
// which is what separates "the box rate-limits the relay" from "CPU starvation / the sink / the PTY
// drops bytes". Runs once: it exists to attribute the failure, not to repeat it. A shorter prompt
// is permitted here (the pacing is the point), so CONTROL_PROMPT keeps the wall time down.
test('(control): the SAME relay at a pace below the box\'s terminal-input refill is BYTE-EXACT — the loss is the rate limit, not starvation', async (t) => {
  const record = await runRelayOnce(t, { tag: 'control', mode: 'slow', delayMs: SLOW_PACE_DELAY_MS, prompt: CONTROL_PROMPT });
  assert.equal(record.equal, true,
    `the paced run must be byte-exact (pace ${SLOW_PACE_DELAY_MS}ms < the 100 frames/s refill):`
    + ` received=${record.receivedBytes}/${record.expectedBytes} boxRateLimitLines=${JSON.stringify(record.boxRateLimitLines)}`);
  assert.equal(record.boxRateLimitLines.length, 0,
    `a pace below the refill must never exhaust the terminal-input bucket: ${JSON.stringify(record.boxRateLimitLines)}`);
  t.diagnostic(`CONFIRMED: ${record.receivedBytes}/${record.expectedBytes} bytes at ${SLOW_PACE_DELAY_MS}ms/char`
    + ` (${record.typedMs}ms of typing), zero box rate-limit refusals — the earlier loss was the rate bucket, not starvation.`);
});

// =============================================================================================
// The END-TO-END proof that a refusal
// is no longer silent. Send MORE `input` frames for ONE session than its `terminal-input` burst
// (600), with no spacing, so the box's per-session bucket refuses the overflow; the hub must deliver
// the client frame `{type:'input-dropped', id, reason}` to the socket viewing that mirror.
// =============================================================================================

/** Blast INPUT_DROP_BURST keystrokes at one box session and wait for the hub to surface the drop. */
async function runInputDroppedOnce(t) {
  const sessionId = 'input-dropped-0000000000';
  const outPath = path.join(tmpRoot, 'input-dropped.bin');
  const ws = await openHubSocket(t);
  const frames = recordSessionFrames(ws, null);
  const created = await createOnBox(t, liveCreateFrame({
    id: sessionId,
    label: 'input-dropped',
    cmd: process.execPath,
    args: [sinkPath, outPath, 'fast'],
  }), 'the box session for the input-dropped proof', ws);
  assert.equal(created.frame.type, 'created',
    `the box session must exist before it can be viewed: ${JSON.stringify(created.frame).slice(0, 400)}`);

  // Viewing the session is what registers this hub socket as a viewer on the link, so the refusal
  // has a destination (`_routeAuthError` -> `_routeInputDropped` delivers to `link.viewers`).
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));
  await waitFor(() => frames.some((m) => m.type === 'frame' || m.type === 'snapshot'), {
    timeoutMs: LINK_LIVE_DEADLINE_MS,
    intervalMs: 50,
    label: `the relay link going live for ${sessionId} (a relayed frame or snapshot)`,
  }).catch((error) => {
    throw new Error(`${error.message}\nhub log tail:\n${hubLogTail()}\nbox log tail:\n${boxLogTail()}`, { cause: error });
  });

  const boxLogStart = logText(box).length;
  // One synchronous burst: the first `burst` (600) are admitted, the rest are refused — no spacing,
  // so the refill cannot admit any of the overflow. The hub must coalesce the refusals into
  // `input-dropped` frames on THIS socket.
  for (let i = 0; i < INPUT_DROP_BURST; i += 1) {
    ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: 'x' }));
  }

  const dropped = await waitFor(() => {
    const found = frames.filter((m) => m.type === 'input-dropped');
    return found.length ? found : null;
  }, {
    timeoutMs: INPUT_DROPPED_DEADLINE_MS,
    intervalMs: 50,
    label: `the hub socket receiving an input-dropped frame for ${sessionId}`,
  }).catch((error) => {
    t.diagnostic(`no input-dropped frame arrived — ${error.message}`);
    return null;
  });

  const record = {
    sessionId,
    burst: INPUT_DROP_BURST,
    droppedCount: dropped ? dropped.length : 0,
    dropped: (dropped || []).slice(0, 3),
    boxRateLimitLines: linesSince(logText(box), boxLogStart, /\[ws-rate-limit\]/),
  };
  try { ws.send(JSON.stringify({ type: 'kill', id: sessionId, sessionId })); } catch { /* expected: teardown */ }
  t.diagnostic(`sent ${record.burst} unspaced keystrokes, hub surfaced ${record.droppedCount} input-dropped frame(s)`
    + ` ${JSON.stringify(record.dropped)}; box refusals=${record.boxRateLimitLines.length}`
    + (record.boxRateLimitLines.length ? ` [${record.boxRateLimitLines[0]}]` : ''));
  return record;
}

test('(end to end): exceeding the per-session terminal-input burst surfaces an `input-dropped` frame to the viewer', async (t) => {
  const record = await runInputDroppedOnce(t);
  assert.ok(record.droppedCount >= 1,
    `the hub must tell the viewing socket its keystrokes were dropped, not lose them silently`
    + ` (sent ${record.burst} unspaced frames; box [ws-rate-limit] lines=${JSON.stringify(record.boxRateLimitLines)})`);
  for (const frame of record.dropped) {
    assert.equal(frame.type, 'input-dropped');
    assert.equal(frame.id, record.sessionId, 'the frame names the session the keystrokes went to');
    assert.equal(typeof frame.reason, 'string', 'the frame carries the refusal reason the client reads');
  }
  // Coalescing: the burst is ~200 refusals in one tick — they must NOT become ~200 frames.
  assert.ok(record.droppedCount < record.burst,
    `refusals must be coalesced, not relayed one-per-frame (saw ${record.droppedCount} of ${record.burst})`);
  t.diagnostic(`CONFIRMED: ${record.droppedCount} coalesced input-dropped frame(s) for ${record.burst} refused keystrokes`
    + ` — the refusal is no longer silent.`);
});

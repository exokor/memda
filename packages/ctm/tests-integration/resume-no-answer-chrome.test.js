'use strict';

// meta-test: the server's latest-answer emitters were deleted (the publish
// ladder, durable read, replay-truth sensor, rollout scan, read-pool ops). This is the
// soak-shaped regression backstop that proves it stays deleted across many resume/reattach
// cycles of the SAME session -- the exact scenario that used to trigger a fresh
// `latest-answer`/`codex-terminal-final` frame on every cold attach.
//
// The pre-fix version of this test could never
// fail against the old server -- it only drove `terminal-bootstrap`, and
// `_latestAnswerPayload` returns null unless `session._latestAnswer`/`_codexTerminalFinal`
// already has text, which a fresh `/bin/cat` session with nothing published never has. This
// version gives the session something the old pipeline WOULD have published (a seeded
// `assistant_final` row in the v2 conversation store, the exact source
// `_latestDurableTerminalAnswer` reads via `latestAssistantFinalV2`) and drives the legacy
// `attach` message every cycle (the actual site that called `_sendLatestAnswer` /
// `replayTruthSensor.verify` unconditionally at the pre-change base)
// alongside the modern `terminal-bootstrap` reattach path. Proven RED against that base in a
// throwaway `git worktree`: with
// this exact seed+attach sequence, the base server answers with a `latest-answer` frame; at
// current HEAD it answers with nothing extra at all -- see the frame-type list asserted below.
//
// HARD safety: before creating any session, assert the fixture's
// HOME is a temp dir, never the real user home -- this file never touches ports 3456/3457 and
// creates only its own mock `/bin/cat` session under a mkdtemp'd CTM_DATA_DIR, never a real
// Claude/Codex session, so there is nothing here that could see or delete a real transcript
// under ~/.claude/projects or ~/.codex. The seeded conversation row is inserted directly into
// this fixture's own isolated `<DATA_DIR>/task-manager.db` via better-sqlite3 -- the same
// tables the server's own migrations create in that same mkdtemp'd file, never a real DB.

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

// Test-side wait deadline = the file's hang guard, never a shorter literal.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

// 20 resumes if the 300s integration-tier budget allows; 10 otherwise.
// Measured locally: each reattach cycle (connect + attach + bootstrap + ack + ready + one
// input round-trip + a bounded settle-window poll + close) runs well under 2s, so 20 fits
// comfortably inside the budget with margin for a loaded host -- kept at 20 for that reason.

const RESUME_COUNT = 20;

const BANNED_FRAME_TYPES = new Set(['latest-answer', 'latest-answer-clear', 'codex-terminal-final']);

// Bounded poll for "did a banned frame arrive", not a fixed sleep -- the settle window a
// cycle waits for the deleted pipeline's async replayTruthSensor.verify() -> read-pool round
// trip to (not) fire before moving on. Proven sufficient against the real async path at
// the pre-change base.
const SETTLE_WINDOW_MS = 800;
const SETTLE_POLL_INTERVAL_MS = 40;

let server;
let DATA_DIR;
let WS_URL;

// The socket's close is the terminal event: a wait on a closed socket fails fast with the log.
function onMessage(ws, predicate, getLog, timeoutMs = HANG_GUARD_MS) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      ws.off('message', listener);
      ws.off('close', onClose);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for WebSocket message\n${getLog ? getLog().slice(-2000) : ''}`));
    }, timeoutMs);
    const listener = (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const onClose = (code) => {
      cleanup();
      reject(new Error(`WebSocket closed (code=${code}) before the awaited message\n${getLog ? getLog().slice(-2000) : ''}`));
    };
    ws.on('message', listener);
    ws.on('close', onClose);
  });
}

// Seeds one `assistant_final` v2 conversation row (schema copied from the real server's own
// migrations, same shape as tests-integration/latest-answer-v2-source.test.js's fixture at
// the pre-change base) directly into this fixture's isolated task-manager.db -- the exact source
// `_latestDurableTerminalAnswer`/`latestAssistantFinalV2` read at base. The server must
// already be ready (migrations applied) before this runs.
function seedAssistantFinalV2Row(dbPath, sessionId, text) {
  const db = new Database(dbPath);
  try {
    const stableKey = `resume-no-answer-chrome-stable-${Date.now()}`;
    db.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provider, created_at_ms)
      VALUES (?, ?, ?, 'assistant_final', ?, ?, 'claude', ?)
    `).run(stableKey, sessionId, `turn-${Date.now()}`, text, Buffer.from(stableKey), Date.now());
    db.prepare(`
      INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
      VALUES (?, ?, ?, 1)
    `).run(sessionId, stableKey, `pos-${Date.now()}`);
  } finally {
    db.close();
  }
}

before(async () => {
  // HARD safety: verify the fixture's HOME is a temp dir before creating anything.
  // tools/test-fixture.js's createTestFixture() (invoked per-file by the explicit-file
  // launcher bin/run-test-suite.js delegates to) sets HOME to `<fixture root>/home`, itself
  // under this run's own mkdtemp'd tmp root -- and, by construction (explicitBaseEnv strips
  // the plain HOME key entirely), the real login HOME can never leak into a test process's
  // env under this key. Verified directly here rather than trusted from upstream comments:
  // HOME must exist, resolve under the OS tmp root, and never equal a bare `/Users/<name>`
  // (or `/home/<name>`) real-login-home shape.
  const homePath = String(process.env.HOME || '');
  assert.ok(homePath, 'process.env.HOME must be set for this test process');
  assert.ok(fs.existsSync(homePath), `process.env.HOME (${homePath}) must exist`);
  const realHomePath = fs.realpathSync(homePath);
  const realTmpDir = fs.realpathSync(os.tmpdir());
  // Under a runner, os.tmpdir() is this FILE's own subdirectory of the run root and the fixture
  // HOME is a sibling inside the same run root (tools/lib-test-env.js perFileTmpDir), so a HOME
  // nested in a run root (isRunTmpRoot walks up) counts as a temp dir too.
  assert.ok(realHomePath.startsWith(realTmpDir) || require('../../../tools/lib-test-env').isRunTmpRoot(realHomePath), `process.env.HOME (${realHomePath}) must live under the OS tmp root (${realTmpDir}) or this run's root, not a real user home`);
  assert.doesNotMatch(realHomePath, /^\/(?:Users|home)\/[^/]+\/?$/, `process.env.HOME (${realHomePath}) must not be a bare real-login-home path`);

  DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-no-answer-chrome-'));
  server = await startServer({ dataDir: DATA_DIR, readyTimeoutMs: HANG_GUARD_MS });
  WS_URL = `ws://127.0.0.1:${server.port}`;
});

after(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  if (DATA_DIR) fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test(`resume/reattach a session with a durable answer ${RESUME_COUNT} times: zero latest-answer-family frames, zero [latest-answer] log lines`, async (t) => {
  const startedAt = Date.now();
  const allFrameTypes = [];

  // Create the one session every reattach cycle targets.
  const createWs = await connectTerminalWebSocket(WS_URL);
  const label = `resume-no-answer-chrome-${Date.now()}`;
  const createdPromise = onMessage(createWs, (m) => m.type === 'created' && m.label === label, () => server.getLog());
  createWs.send(JSON.stringify({ type: 'create', label, cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 80, rows: 24 }));
  const created = await createdPromise;
  const id = created.id;
  try { createWs.close(); } catch { /* expected: best-effort close before the reattach loop */ }

  // Give the session a durable answer the old pipeline would have found and published on
  // every cold attach -- proven to reproduce a real latest-answer frame against the pre-change
  // base. Seeded once; every reattach cycle below re-drives `attach` against it.
  const dbPath = path.join(DATA_DIR, 'task-manager.db');
  seedAssistantFinalV2Row(dbPath, id, 'the seeded assistant_final answer this soak proves stays undelivered');

  for (let cycle = 0; cycle < RESUME_COUNT; cycle += 1) {
    const ws = await connectTerminalWebSocket(WS_URL);
    const cycleTypes = [];
    const recordAll = (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      cycleTypes.push(message.type);
      allFrameTypes.push(message.type);
    };
    ws.on('message', recordAll);

    // The legacy reattach path: at the pre-change base this unconditionally called
    // _sendLatestAnswer + replayTruthSensor.verify(reason:'attach') for the socket.
    ws.send(JSON.stringify({ type: 'attach', id, cols: 80, rows: 24 }));

    // The modern reattach path -- unchanged from the original test, kept for behavioural
    // coverage of the current bootstrap contract.
    const resultPromise = onMessage(ws, (m) => m.type === 'terminal-bootstrap-result' && m.id === id, () => server.getLog());
    ws.send(JSON.stringify({ type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0 }));
    const result = await resultPromise;

    const readyPromise = onMessage(ws, (m) => m.type === 'terminal-bootstrap-ready' && m.id === id, () => server.getLog());
    ws.send(JSON.stringify({ type: 'terminal-bootstrap-ack', id, baseSeq: result.baseSeq }));
    await readyPromise;

    // One input round-trip per cycle -- this is the exact moment the deleted pipeline used
    // to fire a fresh latest-answer/codex-terminal-final frame on cold attach.
    const framePromise = onMessage(ws, (m) => m.type === 'frame' && m.id === id, () => server.getLog());
    ws.send(JSON.stringify({
      type: 'input', id, data: `resume-cycle-${cycle}\n`, inputChannel: 'terminal',
      resumeGeneration: created.resumeGeneration, processGeneration: created.processGeneration,
      clientMessageId: `resume-no-answer-chrome-${cycle}-${Date.now()}`,
    }));
    await framePromise;

    // Bounded settle-window poll (tools/wait-for.js's waitFor, the one sanctioned
    // real-timer poll) for the async replayTruthSensor.verify() -> read-pool round trip the
    // deleted pipeline used to run off the back of `attach`, instead of a fixed sleep. A
    // resolve means a banned frame arrived (bad); a reject/timeout means the window closed
    // clean (expected at HEAD, proven NOT to happen at the pre-change base).
    let bannedType = null;
    try {
      bannedType = await waitFor(
        () => cycleTypes.find((type) => BANNED_FRAME_TYPES.has(type)),
        { timeoutMs: SETTLE_WINDOW_MS, intervalMs: SETTLE_POLL_INTERVAL_MS, label: `cycle ${cycle} banned-frame settle window` },
      );
    } catch {
      // expected: no banned frame arrived within the settle window -- the deleted pipeline
      // stays deleted
    }
    assert.equal(bannedType, null, `cycle ${cycle}: got a banned frame type '${bannedType}'`);

    ws.off('message', recordAll);
    try { ws.close(); } catch { /* expected: best-effort close between reattach cycles */ }
  }

  const bannedSeen = allFrameTypes.filter((type) => BANNED_FRAME_TYPES.has(type));
  assert.deepEqual(bannedSeen, [], `${RESUME_COUNT} reattach cycles must never see a latest-answer-family frame; saw: ${JSON.stringify(bannedSeen)}`);

  const log = server.getLog();
  const answerLogLines = log.split('\n').filter((line) => line.includes('[latest-answer]'));
  assert.deepEqual(answerLogLines, [], `server log must contain zero [latest-answer] lines; found: ${JSON.stringify(answerLogLines)}`);

  const durationMs = Date.now() - startedAt;
  t.diagnostic(`resume-no-answer-chrome: ${RESUME_COUNT} cycles, ${allFrameTypes.length} total frames observed, ${durationMs}ms`);
});

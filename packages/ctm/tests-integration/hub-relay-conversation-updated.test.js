'use strict';

// END TO END across TWO REAL CTM INSTANCES: a box's `conversation-updated`
// reaches a hub socket that is viewing that box session, and the hub's own message read then serves
// the rows the push was about.
//
// The bug: the hub relay read a relayed frame's session as `id || sessionId`, but
// `_notifyConversationUpdated` (server.js:9135-9185) broadcasts `{type:'conversation-updated',
// ctmSessionId, ...}` with no `id` at all — the session is named ONLY by `ctmSessionId` — so
// `_frameSessionId` (lib/remote-machine-link.js:298-305) returned '' and the frame was dropped at
// the relay's unroutable branch. A hub browser viewing a box session therefore never refetched.
//
// Topology (the one tests-integration/hub-bridge-two-instance.test.js uses, reused through
// tests/helpers/remote-pair.js — no new fixture is invented here):
//   hub (A)  boots, registers the box through the REAL `POST /api/machines` pin, and its browser
//            socket creates + views the session; the create is relayed to the box.
//   box (B)  its own data dir and the same CTM_SYNC_PEER_TOKENS, so it authorises A's peer bearer.
//            B owns the PTY, the session row, and the transcript watcher.
//
// The trigger is a REAL production path, never a test hook:
//   1. a browser socket on the HUB views the mirror session (`attach`), which makes the relay dial
//      a viewer link to the box and send `attach` + `keyframe-req` upstream; the BOX's own
//      `handleAttach` (lib/terminal-attach-geometry.js:76-78) pushes that relay socket into
//      `session.clients` — the exact set `broadcastToSession` (server.js:26807) fans out to.
//   2. a Claude turn lands on the box: bytes are appended to
//      `<HOME>/.claude/projects/<project>/<sessionId>.jsonl`. The box's own JSONL watcher
//      (lib/fs-watcher.js:30, started at server.js:54046) turns that append into a `file-change`
//      event (`_scanWatchedDirs`/`_rescanWatchedDirs`, lib/fs-watcher.js:774-805).
//   3. `_handleClaudeWatcherChange` (server.js:15123) hands the file to the transcript-delta
//      pipeline, whose `applyTranscriptDelta` commits the new rows (workers/db-owner-worker.js:1676)
//      and then pushes `_notifyConversationUpdated(sessionId, {reason:'jsonl-file-change'})`
//      (server.js:53942). This is the same chain a live Claude turn takes — no discovery sweep, no
//      manual import route, no test-only seam.
//
// The transcript is seeded BEFORE the box boots so the watcher's very first scan already knows the
// file (that scan is deliberately silent — lib/fs-watcher.js:787-791); the later append is
// therefore a genuine `file-change`, not a startup `file-new` that the box would have to
// re-discover.
//
// No fetch is stubbed and no handler is called directly: every request travels the real HTTP gate,
// the real auth context, the real router, the real WS dispatch and the real relay on both hosts.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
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
  createOnBox,
  liveCreateFrame,
  recordSessionFrames,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// A box session id that is also a canonical uuid, so the same value is valid as a CTM session id,
// a Claude transcript file stem and a session ref alike.
const BOX_SESSION_ID = 'cafebabe-0000-4000-8000-000000000068';
const BOX_SESSION_LABEL = 'wp3 conv freshness on the box';

// The project entry the transcript is filed under. `decodeProjectEntry` maps `-tmp` to `/tmp`;
// nothing on the read path depends on it beyond being a directory name the watcher walks.
const BOX_PROJECT_ENTRY = '-tmp-wp3-box';

// The seed row (written before boot, see above) and the two rows a real Claude turn adds. The
// markers are what the test looks for in the hub's own `/api/session/messages` answer.
const SEED_TEXT = 'wp3-conv-seed-marker: the tab was opened before the turn';
const PROMPT_TEXT = 'wp3-conv-prompt-marker: explain the relay drop';
const ASSISTANT_TEXT = 'wp3-conv-answer-marker: the frame was named only by ctmSessionId';

let tmpRoot = '';
/** The HOME both server children run with: a temp dir, never the real home (see boxTranscriptPath). */
let tempHome = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubInstanceId = '';
let boxInstanceId = '';

/**
 * The transcript file the BOX's watcher and importer both discover.
 *
 * `lib/fs-watcher.js:30` and `session-utils.js:547` build the discovery root from `process.env.HOME`.
 * The test gives BOTH server children its own temp HOME (`tempHome`) instead of trusting the runner
 * to export one: a run without a hermetic HOME can write this fixture transcript into the real
 * `~/.claude/projects` and mirror the test server's tokens into the real
 * `~/.memda/config-cache.json`. The file this test
 * writes is still the file the box watches — no production seam is added for the test.
 */
function boxTranscriptPath() {
  assert.ok(tempHome, 'before() must create the temp HOME before any transcript is written');
  return path.join(tempHome, '.claude', 'projects', BOX_PROJECT_ENTRY, `${BOX_SESSION_ID}.jsonl`);
}

/** One Claude Code transcript line, in the shape the transcript parser reads. */
function transcriptLine(record) {
  return `${JSON.stringify(record)}\n`;
}

/** Append lines to the box's transcript — the write a running Claude Code session performs. */
function appendTranscript(records) {
  const filePath = boxTranscriptPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, records.map(transcriptLine).join(''));
  return filePath;
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-relay-conv-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  tempHome = path.join(tmpRoot, 'home');
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  // Seed the transcript BEFORE either host boots: the watcher's first scan must already see the
  // file (it stays silent about files it inherits — lib/fs-watcher.js:787-791), so the append the
  // test makes later is a real `file-change` event rather than a startup `file-new`.
  appendTranscript([{
    type: 'user',
    uuid: 'wp3-seed',
    sessionId: BOX_SESSION_ID,
    cwd: '/tmp',
    version: '2.0.0',
    timestamp: '2026-10-31T06:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: SEED_TEXT }] },
  }]);

  // The box must ingest the appended turn into the v2 conversation store, because that store is the
  // ONLY history source the read path consults: `lib/session-messages-page.js:297` defines
  // `_useV2History` as "the v2 table exists" and `lib/session-messages-read-selection.js:73-105`
  // `getMessagesHwm` reports rows from `conversation_text_items_v2` alone, so an ingest that wrote
  // only the retired legacy store would leave `/api/session/messages` permanently degraded
  // (`row_import_pending` / `canonical_rows_not_ready`) for every session.
  //
  // Node's test runner exports `NODE_TEST_CONTEXT` into this process, the fixture spreads
  // `process.env` into the server child, and `lib/transcript-store.js:1717-1722` reads that as
  // "inside the test harness" and takes the legacy ingest branch unless the v2 flag is set — the
  // same fixture convention `tests-integration/conversation-store-v2.test.js:2058` and
  // `tests-integration/targeted-conversation-import.test.js:44` already use. Production never has
  // `NODE_TEST_CONTEXT`, so this restores production behaviour and adds no production seam.
  const boxEnv = { ...hostEnv(BOX_TAG), HOME: tempHome, CTM_CONVERSATION_V2_TRANSCRIPT_INGEST: '1' };
  box = await startServer({ dataDir: boxDir, env: boxEnv, readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: { ...hostEnv(HUB_TAG), HOME: tempHome }, readyTimeoutMs: HANG_GUARD_MS });

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts are distinct machines');
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${hub.port}`, boxInstanceId });

  // The REAL pin: the manifest probe is the identity, so the row's instance id is the box's own
  // minted id. The hub now has a machine it can relay `create`/`attach` for.
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Box A' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, boxInstanceId);
  assert.equal(registered.body.machine.health, 'reachable');
});

after(async () => {
  for (const srv of [box, hub]) {
    if (!srv) continue;
    try {
      await srv.stop();
    } catch {
      // expected: best-effort teardown of a server that already exited
    }
  }
  box = null;
  hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('a box `conversation-updated` reaches the hub viewer socket, and the hub read then serves the committed row', async (t) => {
  // --- 1. create the session ON THE BOX, through the hub -------------------------------
  const created = await createOnBox(
    t,
    liveCreateFrame({ id: BOX_SESSION_ID, label: BOX_SESSION_LABEL, cmd: '/bin/cat' }),
    'the box\'s created frame relayed by the hub',
  );
  assert.equal(created.frame.type, 'created', `the box created the session: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine, boxInstanceId, 'the relayed frame names the box');
  const ws = created.ws;

  // --- 2. the hub browser VIEWS the mirror session -------------------------------------
  // Everything the hub relays for this id lands here, in arrival order.
  const relayed = recordSessionFrames(ws, [BOX_SESSION_ID]);
  const allFrames = recordSessionFrames(ws, null);
  // A `conversation-updated` frame is named by `ctmSessionId` and carries NO `id` (server.js:9160-9178),
  // which is exactly why the relay dropped it — so this family is keyed on that field, not `id`.
  const convUpdates = () => allFrames.filter(
    (m) => m.type === 'conversation-updated' && m.ctmSessionId === BOX_SESSION_ID,
  );

  // Every wait is an EVENT wait with a bounded, non-literal deadline (the file's hang guard); on
  // failure the thrown message carries what the two hosts were actually saying, so a red run is
  // diagnosable without a second reproduction.
  const waiting = async (what, predicate) => {
    try {
      return await waitFor(predicate, {
        timeoutMs: Math.min(HANG_GUARD_MS, 60000), intervalMs: 250, label: what,
      });
    } catch (error) {
      const boxLog = box.getLog().split('\n')
        .filter((l) => /jsonl-watcher|transcript-delta|targeted-import|applyTranscript|parseTranscript|catchUpTranscript/i.test(l))
        .slice(-20).join('\n');
      throw new Error(`${error.message}\nrelayed id-keyed frames: ${JSON.stringify(relayed.map((m) => m.type)).slice(0, 200)}`
        + `\nconversation-updated frames: ${JSON.stringify(convUpdates()).slice(0, 800)}`
        + `\ntranscript ${boxTranscriptPath()} (exists=${fs.existsSync(boxTranscriptPath())})`
        + `\nbox log (watcher/import lines):\n${boxLog}`, { cause: error });
    }
  };

  // `attach` naming a MIRROR session is diverted by the hub relay, which dials the viewer link to
  // the box and issues the upstream attach + keyframe-req — no hub-local session is created.
  ws.send(JSON.stringify({ type: 'attach', id: BOX_SESSION_ID }));

  // CAUSAL LINK-READY BARRIER (no sleep, no guessed delay): only a hub socket the relay has
  // registered as a viewer of this session can receive a relayed fan-out frame, and `/bin/cat`
  // echoes every relayed keystroke, so "the echo arrived" IS "the viewer link is live and the box
  // holds the relay socket in session.clients".
  const attachProbe = 'wp3-attach-probe';
  ws.send(JSON.stringify({ type: 'input', id: BOX_SESSION_ID, sessionId: BOX_SESSION_ID, data: `${attachProbe}\n` }));
  await waiting('the box echo of a relayed keystroke (the viewer link is live)',
    () => relayed.some((m) => m.type === 'frame' && JSON.stringify(m).includes(attachProbe)));
  t.diagnostic('viewer link live: the box echoed the relayed keystroke back to the hub socket.');

  // --- 3. a real Claude turn lands on the box ------------------------------------------
  // Everything the box has said about this session so far; the push this test asserts on must be a
  // NEW one, so a frame the box emitted while the tab was opening can never satisfy it.
  const arrivedBefore = convUpdates().length;
  const transcriptPath = appendTranscript([
    {
      type: 'user',
      uuid: 'wp3-u1',
      sessionId: BOX_SESSION_ID,
      cwd: '/tmp',
      version: '2.0.0',
      timestamp: '2026-10-31T06:00:10.000Z',
      message: { role: 'user', content: [{ type: 'text', text: PROMPT_TEXT }] },
    },
    {
      type: 'assistant',
      uuid: 'wp3-a1',
      parentUuid: 'wp3-u1',
      sessionId: BOX_SESSION_ID,
      cwd: '/tmp',
      version: '2.0.0',
      timestamp: '2026-10-31T06:00:11.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: ASSISTANT_TEXT }] },
    },
  ]);
  assert.ok(fs.existsSync(transcriptPath), `the box transcript exists at ${transcriptPath}`);

  // --- 4: the hub viewer receives the box's conversation-updated ------------------
  const frame = await waiting('the box\'s conversation-updated for the viewed session, relayed to the hub socket',
    () => convUpdates().slice(arrivedBefore).pop());
  assert.equal(frame.ctmSessionId, BOX_SESSION_ID,
    `the push names the session by ctmSessionId: ${JSON.stringify(frame).slice(0, 300)}`);
  assert.ok(Number(frame.inserted) >= 1 || Number(frame.rowHwm && frame.rowHwm.rowCount) >= 1,
    `the push carries committed-row evidence: ${JSON.stringify(frame)}`);
  t.diagnostic(`the hub viewer socket received ${JSON.stringify(frame)}`);

  // --- 5: the hub's own read now serves the rows that triggered it ----------------
  // The hub holds no local session row for a mirror id, so this answer can only have come from the
  // box (lib/api/sessions.js:1323 -> lib/remote-session-forward.js:88+), which is exactly how a
  // real hub page reads a box session.
  const read = await waiting('the hub read of the box session to carry the committed rows', async () => {
    const res = await api(hub, 'GET', `/api/session/messages?id=${BOX_SESSION_ID}&limit=50`);
    if (res.status !== 200) return false;
    return res.text.includes(PROMPT_TEXT) && res.text.includes(ASSISTANT_TEXT) ? res : false;
  });
  assert.equal(read.status, 200, `GET /api/session/messages on the hub: ${read.status} ${read.text.slice(0, 400)}`);
  t.diagnostic('the hub\'s /api/session/messages answer carries both committed rows.');

  // No other session's conversation push leaked onto this viewer socket.
  assert.equal(allFrames.some((m) => m.type === 'conversation-updated' && m.ctmSessionId !== BOX_SESSION_ID), false,
    'the hub relayed a conversation push for a session this socket is not viewing');
});

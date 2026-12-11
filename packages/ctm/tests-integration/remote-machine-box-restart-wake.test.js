'use strict';

// Measure and pin (box MCP + deferred wake).
//
// THE DEFECT THIS FILE REPRODUCES:
//   After the BOX CTM is stopped and restarted, the hub's viewer link reopens (hub log
//   `[machine-link] open id=<box> kind=viewer attempts=4`). The hub's browser view of a box session
//   shows "⚠ Synchronizing terminal…", then "Session is parked — press Resume", and only goes live
//   after a manual Retry ~3.5 minutes later. The hub re-sends `attach` + `keyframe-req` +
//   `wake` for every viewed session ONCE, on the viewer link's hello (lib/remote-machine-link.js
//   `_onHello` -> `_attachUpstream` -> lib/remote-machine-link-helpers.js `upstreamAttachFrames`) and
//   never again — so if that single `wake` is refused (the box's session map not yet populated, the
//   activation gate busy, the start back-off'd) the view stays parked until a human presses Retry.
//
// WHAT THIS FILE DOES (measure, do NOT fix production behaviour):
//   create sessions ON THE BOX through the hub, view one of them exactly as the real
//               client does (`view` + `attach` on a hub browser socket), confirm live output, restart
//               the BOX CTM on the same data dir/port, then — sending NOTHING from the browser socket
//               — require proof the viewed session is live again inside a bounded deadline. On today's
//               code this is expected to FAIL; the failure message carries the whole frame/log trail.
//   a FRESH session created through the hub (no restart): the hub browser socket must
//               receive terminal output with no wake/Retry, and the hub's forwarded
//               `GET /api/session/messages?id=<id>` is polled across ~20 s recording status + reason.
//
// The fixture is ../tests/helpers/remote-pair.js (the SAME module the hub-restart meta-test drives),
// and the box restart is the hub-restart test's own primitive with the roles swapped: stop the BOX
// (SIGTERM — a clean shutdown leaves its startup_tasks rows 'running', so the next boot restores
// them) and boot the SAME data dir on the SAME port.
//
// WHY THREE SESSIONS (and not one): `classifyStartupTaskRestore` (lib/resume-admission.js) makes
// ordinal 0 EAGER (the first startup task is spawned by the restore loop itself) and every later
// ordinal 'defer' — with the box's CTM_RESTORE_FAST_SESSION_COUNT default 0. A single session would
// therefore boot EAGER and never exercise the deferred/wake path the live failure is about. The
// session this test VIEWS is the middle one, and the boot drain auto-resumes at most ONE deferred
// session, most-recent-first (`CTM_AUTO_RESUME_DEFERRED` default 'active' ⇒ limit 1) — so the last
// session is the drain's likely pick and the viewed middle session is the one that must be brought
// back by the hub's own `wake` (or not, which is the measurement).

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
  openHubSocket,
  createOnBox,
  liveCreateFrame,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// The bound: the live failure went un-recovered for ~3.5 min; a session that is not live again
// within 30 s of the box's boot is the failure this test pins. Justified: the box's boot restore loop
// paces deferred placeholders at RESTORE_DEFERRED_PLACEHOLDER_GAP_MS (0-250 ms) and the hub's
// viewer-link dial back-off is bounded by BACKOFF_CAP_MS, so 30 s is >20x the observed reconvergence.
const LIVE_DEADLINE_MS = 30000;
const RELAY_DEADLINE_MS = 10000;
const POLL_INTERVAL_MS = 100;
// The transcript window: how long the forwarded /api/session/messages read is sampled.
const MESSAGES_WINDOW_MS = 20000;
const MESSAGES_SAMPLE_MS = 2000;

// The frame types that are PROOF of a live terminal (a running PTY's output/keyframe/snapshot), as
// opposed to a recovery/refusal frame. `session-restore-deferred{starting:false}` is NOT proof — it is
// exactly the frame that latches the client's parked chip (public/js/terminal/runtime-23.js).
const LIVE_PROOF_TYPES = new Set(['frame', 'frame-v2', 'snapshot', 'keyframe', 'terminal-bootstrap']);
// The lifecycle replies that prove the box accepted and STARTED the session.
const LIVE_PROOF_LIFECYCLE = new Set(['started']);

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubWsUrl = '';
let boxInstanceId = '';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-box-restart-wake-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubWsUrl = `ws://127.0.0.1:${hub.port}`;

  const hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts must be distinct machines');

  // Register the box on the hub through the REAL route (the manifest probe IS the identity pin).
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Wake Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.ok, true);
  assert.equal(registered.body.machine.instanceId, boxInstanceId, 'the pin is the box manifest id');

  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: hubWsUrl, boxInstanceId });
});

after(async () => {
  // `box` is whichever instance is live at the end (the restarted one); stop() is idempotent per object.
  for (const srv of [hub, box]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: already stopped */ }
  }
  box = null;
  hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function boxLogTail(n = 4000) {
  try { return box && box.getLog ? box.getLog().slice(-n) : '(no box)'; } catch { return '(box log unavailable)'; }
}

function hubLogTail(n = 2500) {
  try { return hub && hub.getLog ? hub.getLog().slice(-n) : '(no hub)'; } catch { return '(hub log unavailable)'; }
}

/** The restart primitive: stop the BOX, boot the SAME data dir on the SAME port, rebind the fixture. */
async function restartBox() {
  const port = box.port;
  await box.stop();
  const restarted = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), port, readyTimeoutMs: HANG_GUARD_MS });
  box = restarted;
  configureRemotePair({ boxInstanceId });
  return restarted;
}

/** A frame is "proof of a live terminal" for `id`. */
function isLiveProof(msg, id) {
  if (!msg || msg.id !== id) return false;
  if (LIVE_PROOF_TYPES.has(msg.type)) return true;
  return msg.type === 'session-lifecycle-result' && msg.action === 'wake'
    && msg.ok === true && LIVE_PROOF_LIFECYCLE.has(msg.status);
}

/** A compact, timestamped view of every frame a hub socket saw for `ids`. */
function frameTrail(frames, ids, t0) {
  return frames
    .filter((m) => !ids || ids.includes(m.id))
    .map((m) => `${m._at == null ? '?' : `+${m._at}ms`} ${m.type}`
      + `${m.id ? ` id=${String(m.id).slice(-6)}` : ''}`
      + `${m.action ? ` action=${m.action}` : ''}`
      + `${m.ok === undefined ? '' : ` ok=${m.ok}`}`
      + `${m.status ? ` status=${m.status}` : ''}`
      + `${m.code ? ` code=${m.code}` : ''}`
      + `${m.starting === undefined ? '' : ` starting=${m.starting}`}`
      + `${m.error ? ` error=${String(m.error).slice(0, 80)}` : ''}`)
    .join('\n  ');
}

/** Record frames with a `_at` (ms since `t0`) stamp on the SAME pass as `recordSessionFrames`. */
function recordStamped(ws, ids, t0) {
  const frames = [];
  ws.on('message', (raw) => {
    let msg = null;
    try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: non-JSON lanes are not relay frames */ }
    if (msg && (!ids || ids.includes(msg.id))) { msg._at = Date.now() - t0; frames.push(msg); }
  });
  return frames;
}

/** The box stdout lines to correlate, verbatim (each line already carries the log's own ISO stamp). */
function restoreLogLines(log) {
  const wanted = [
    /All \d+ session\(s\) restored/,
    /Restoring \d+ session\(s\)/,
    /Auto-resuming \d+ of \d+ deferred/,
    /Deferring auto-resume of \d+ deferred session/,
    /deferred PTY restore for/,
    /\[restore\] adopted \d+\/\d+ hosted sessions/,
    /\[lifecycle\] activate id=/,
    /\[lifecycle\] wake refused id=/,
  ];
  return String(log || '').split('\n')
    .filter((line) => wanted.some((re) => re.test(line)))
    .map((line) => `  ${line.trim()}`)
    .join('\n');
}

test('(live): a box CTM restart must bring a hub-viewed deferred session back WITHOUT the browser sending anything', async (t) => {
  const ids = [
    'wp0-box-restart-0000-0000000001', // ordinal 0 — EAGER at boot
    'wp0-box-restart-0000-0000000002', // ordinal 1 — DEFERRED (the session under test)
    'wp0-box-restart-0000-0000000003', // ordinal 2 — DEFERRED
    'wp0-box-restart-0000-0000000004', // ordinal 3 — DEFERRED (the boot drain's likely pick)
  ];
  const viewedId = ids[1];

  const ws = await openHubSocket(t);
  const bootAt = Date.now();
  const frames = recordStamped(ws, ids, bootAt);

  // --- 1. Three sessions ON THE BOX through the hub -------------------------------------------
  for (const id of ids) {
    const { frame } = await createOnBox(t, liveCreateFrame({ id, label: `wp0 ${id.slice(-4)}` }),
      `the box session ${id}`, ws);
    assert.equal(frame.type, 'created',
      `fixture: the box session ${id} must exist: ${JSON.stringify(frame)}\nhub log tail:\n${hubLogTail()}`);
    assert.equal(frame.machine, boxInstanceId, `fixture: ${id} was created on the box`);
  }

  // --- 2. View the MIDDLE session exactly as the real client does (view + attach) --------------
  ws.send(JSON.stringify({ type: 'view', ids: [viewedId], activeId: viewedId, reason: 'wp0-view' }));
  ws.send(JSON.stringify({ type: 'attach', id: viewedId }));

  await waitFor(() => frames.some((m) => isLiveProof(m, viewedId)), {
    timeoutMs: RELAY_DEADLINE_MS, intervalMs: POLL_INTERVAL_MS,
    label: `fixture: live output for the viewed ${viewedId} BEFORE the restart`,
  }).catch((error) => {
    throw new Error(`${error.message}\nframes:\n  ${frameTrail(frames, ids, bootAt)}\nbox log tail:\n${boxLogTail()}`, { cause: error });
  });
  // NOTE: no keystroke is typed into the VIEWED session. The boot drain auto-resumes at most ONE
  // deferred session, most-recent-first by lastMeaningfulActivityAt (server/parts/56-create-host.js
  // `_autoResumeDeferredSessions`); typing into the viewed session would make it the drain's pick and
  // hide the very path under test (the hub's one `wake`). The post-attach snapshot alone is proof of
  // live output, so the viewed session stays the OLDEST deferred one — the one only `wake` can revive.
  t.diagnostic(`fixture: ${viewedId} is live before the restart (post-attach snapshot observed; no input typed).`);

  // --- 3. Restart the BOX; the browser socket sends NOTHING from here on ----------------------
  const framesBefore = frames.length;
  const restartAt = Date.now();
  await restartBox();
  const boxBootWall = Date.now();
  t.diagnostic(`the box was restarted on ${box.url} (took ${boxBootWall - restartAt}ms); the hub was never stopped.`);

  // --- 4. Within the deadline, WITHOUT sending any frame, the browser must see proof ---
  const deadline = LIVE_DEADLINE_MS;
  let proof = null;
  let failure = null;
  try {
    proof = await waitFor(() => frames.find((m, i) => i >= framesBefore && isLiveProof(m, viewedId)), {
      timeoutMs: deadline, intervalMs: POLL_INTERVAL_MS,
      label: `the box brings ${viewedId} live again within ${deadline}ms of its boot, with NO frame sent by the browser`,
    });
  } catch (error) {
    failure = error;
  }

  // The measurement this test exists for: name the observed hypothesis with the frame/log evidence.
  const post = frames.filter((m, i) => i >= framesBefore);
  const refused = post.filter((m) => m.type === 'session-lifecycle-result' && m.action === 'wake' && m.ok === false);
  const parkedFrame = post.find((m) => m.type === 'session-restore-deferred');
  const wakeAccepted = post.find((m) => m.type === 'session-lifecycle-result' && m.action === 'wake' && m.ok === true);
  const boxLog = box && box.getLog ? box.getLog() : '';
  const hubLog = hub && hub.getLog ? hub.getLog() : '';
  const hubLinkLines = String(hubLog).split('\n')
    .filter((line) => /\[machine-link\] (open|close)|\[remote-catalog\] seed/.test(line))
    .slice(-12).map((line) => `  ${line.trim()}`).join('\n');
  const observation =
    `\n--- MEASUREMENT (all values are wall-clock; box booted at +${boxBootWall - bootAt}ms of the test) ---\n`
    + `frames the box relayed for the viewed id ${viewedId} after the restart:\n  ${frameTrail(post, [viewedId], bootAt) || '(none)'}\n`
    + `all frames for the four ids after the restart:\n  ${frameTrail(post, ids, bootAt) || '(none)'}\n`
    + `wake verdict: ${wakeAccepted ? `accepted (status=${wakeAccepted.status})` : refused.some((m) => m.code === 'session_not_found') ? 'REFUSED code=session_not_found (the hub\'s wake arrived before the box inserted the session)' : refused.length ? `REFUSED ${JSON.stringify(refused.map((m) => m.code || m.error))}` : 'NO wake reply observed on this socket (the link never re-attached)'}\n`
    + `parked frame (session-restore-deferred) relayed: ${parkedFrame ? `yes starting=${parkedFrame.starting} at +${parkedFrame._at}ms` : 'no'}\n`
    + `box restore/lifecycle log lines (verbatim, full box log):\n${restoreLogLines(boxLog) || '  (none matched)'}\n`
    + `hub machine-link lines (open/close + catalog seed):\n${hubLinkLines || '  (none)'}\n`
    + `box log tail:\n${boxLog.slice(-3000)}\n`
    + `hub log tail:\n${hubLogTail()}`;

  if (failure) {
    throw new Error(`FAILED: ${viewedId} was NOT live again within ${deadline}ms of the box's boot, with no frame sent by the browser.\n${failure.message}\n${observation}`,
      { cause: failure });
  }
  t.diagnostic(`${viewedId} came back live (${proof.type}${proof.status ? ` status=${proof.status}` : ''}) at +${proof._at}ms, without the browser sending any frame.${observation}`);
});

test('(live): a FRESH hub-created session renders without a wake, and the forwarded /api/session/messages read is sampled', async (t) => {
  // NOTE the uuid shape: `GET /api/session/messages` validates its `?id=` against SESSION_ID_RE
  // (server/parts/20-api-session.js:17 `/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/`),
  // so a fixture-style slug id (e.g. `wp0-fresh-session-...`, which the WS create path DOES accept)
  // would make the read answer 400 `invalid_session_id` before any projection runs — an artefact of
  // the id, not the behaviour under measurement. A uuid-shaped id keeps the read on its real path.
  const id = 'a0b00000-0000-4000-8000-0000000000c3';
  const ws = await openHubSocket(t);
  const t0 = Date.now();
  const frames = recordStamped(ws, [id], t0);

  const { frame } = await createOnBox(t, liveCreateFrame({ id, label: 'wp0 fresh' }), `the fresh box session ${id}`, ws);
  assert.equal(frame.type, 'created', `fixture: the fresh box session must exist: ${JSON.stringify(frame)}`);

  // The real client views it with view + attach and sends NOTHING else.
  ws.send(JSON.stringify({ type: 'view', ids: [id], activeId: id, reason: 'wp0-view' }));
  ws.send(JSON.stringify({ type: 'attach', id: id }));

  // Sample the hub's forwarded conversation read across the window; record status + reason.
  const samples = [];
  const sampleOnce = async (server, into) => {
    try {
      const res = await api(server, 'GET', `/api/session/messages?id=${encodeURIComponent(id)}`);
      const result = (res.body && res.body.result) || null;
      into.push({
        atMs: Date.now() - t0,
        status: res.status,
        resultStatus: result && result.status,
        source: result && result.source,
        reason: result && result.reason,
        retryAfterMs: res.body && res.body.retryAfterMs,
        freshness: res.body && res.body.timeline && res.body.timeline.freshness,
        ok: res.status === 200,
      });
    } catch (error) {
      into.push({ atMs: Date.now() - t0, status: 'throw', reason: String(error && error.message).slice(0, 200), ok: false });
    }
  };
  await sampleOnce(hub, samples);
  // The box's OWN local read of the same route, once — so a hub-side refusal can be told apart from a
  // box-side one (`[conv-serve] refused reason=canonical_rows_not_ready` is the box's).
  const boxSamples = [];
  await sampleOnce(box, boxSamples);
  const boxLocal = boxSamples[0];
  const sampler = setInterval(() => { void sampleOnce(hub, samples); }, MESSAGES_SAMPLE_MS);
  if (sampler && typeof sampler.unref === 'function') sampler.unref();
  t.after(() => clearInterval(sampler));

  try {
    await waitFor(() => frames.some((m) => isLiveProof(m, id)), {
      timeoutMs: RELAY_DEADLINE_MS, intervalMs: POLL_INTERVAL_MS,
      label: `terminal output for the fresh ${id} with no wake/Retry frame sent`,
    });
  } catch (error) {
    clearInterval(sampler);
    throw new Error(`${error.message}\nframes:\n  ${frameTrail(frames, [id], t0)}\n`
      + `messages samples: ${JSON.stringify(samples)}\nbox log tail:\n${boxLogTail()}\nhub log tail:\n${hubLogTail()}`, { cause: error });
  }
  // No parked chip may have been latched: the box must not have answered a bare attach with
  // `session-restore-deferred{starting:false}` for a FRESH session.
  const parked = frames.filter((m) => m.type === 'session-restore-deferred' && m.starting === false);
  assert.equal(parked.length, 0,
    `a FRESH session must not answer the bare attach with session-restore-deferred{starting:false}: ${JSON.stringify(parked)}`);

  await new Promise((resolve) => setTimeout(resolve, Math.max(0, MESSAGES_WINDOW_MS - (Date.now() - t0))));
  clearInterval(sampler);
  const statuses = [...new Set(samples.map((s) => s.status))];
  t.diagnostic(`CONFIRMED: the fresh session pushed terminal output with no wake; `
    + `/api/session/messages statuses over ${MESSAGES_WINDOW_MS}ms = ${JSON.stringify(statuses)}; `
    + `box-local first read = ${JSON.stringify(boxLocal)}; `
    + `samples = ${JSON.stringify(samples)}`);
});

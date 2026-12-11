'use strict';

// Acceptance test for the restart contract.
//
// The invariant this file turns into a gate: a hub restart never ends the box's sessions. The BOX
// owns the PTY and never dials the hub, so the sessions survive the restart, and the restarted hub
// rebuilds mirror relaying from its first catalog fetch and lists them again. This file asserts that
// contract with TWO REAL CTM instances and a REAL hub restart:
//
//   After the hub restart, the machine sweep + catalog fetch puts the box's three mirror rows
//          back on the hub's own session list, `machineHealth === 'reachable'`, as the WHOLE box row
//          (same key set as the pre-restart row — not a degraded allowlist),
//   The server-side tab order (`ui_tab_order` / `ui_active_session`) is byte-equal across the
//          restart — the hub restart never moves the user's tabs,
//   A NEW browser attach for a mirror id is relayed to the box and the box's keyframe comes
//          back; a keystroke typed into it is echoed by the box's PTY (the create test's
//          pattern, re-proven after the restart),
//   The box's session process is the SAME pid: the box was never stopped, its rows are
//          unchanged, and the pid it reports for the session is unchanged across the restart.
//   Two CONSECUTIVE restarts leave no duplicate rows: each id is listed exactly once.
//
// Everything here is bounded (no sleeps): the catalog wait polls the hub's own list, and the relay
// waits are the create test's `waitFor` verdict deadlines. The fixture (peer tokens, host env, the
// live create/API/WS helpers) is ../tests/helpers/remote-pair.js — the SAME module the create test
// uses, so this test cannot drift into a second, softer fixture.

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
  readSessionRow,
  openHubSocket,
  createOnBox,
  hubList,
  recordSessionFrames,
  liveCreateFrame,
} = require('../tests/helpers/remote-pair');
// The local saved-tab owner hints — the demand mechanism the focused cases below pin.
const { createRemoteTabInterests, createMirrorSessionLookup, MAX_SAVED_IDS, MAX_ENCODED_BYTES } = require('../lib/remote-tab-interests');
// The extracted PUT /api/settings implementation and the REAL classification/response helpers it is
// wired to in production; only the four collaborators api-prompts owns are faked below.
const { handlePutSettings: handlePutSettingsWrite } = require('../lib/api/settings-write');
const { classifySqliteError } = require('../lib/sqlite-driver');
const { routeError } = require('../lib/route-error');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// The keyframe bound: a fresh attach must yield the box's keyframe inside this.
const KEYFRAME_DEADLINE_MS = 10000;
// The catalog bound: the restarted hub is booted with a 2 s sweep, so a catalog that has NOT landed
// after 30 s is a real failure, not a slow one. Never a sleep — a bounded poll of the hub's list.
const CATALOG_DEADLINE_MS = 30000;
const POLL_INTERVAL_MS = 500;
// The one place the restart's sweep cadence is pinned. The FIRST
// hub boot keeps the create test's quiet cadence: its catalog arrives from the create itself.
const RESTARTED_SWEEP_ENV = { CTM_SYNC_POLL_INTERVAL_MS: '2000' };

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubWsUrl = '';
let hubInstanceId = '';
let boxInstanceId = '';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-restart-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubWsUrl = `ws://127.0.0.1:${hub.port}`;

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts must be distinct machines');

  // Register the box on the hub through the REAL route (the manifest probe IS the identity pin).
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Restart Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.ok, true);
  assert.equal(registered.body.machine.instanceId, boxInstanceId, 'the pin is the box manifest id');
  assert.equal(registered.body.machine.health, 'reachable');

  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: hubWsUrl, boxInstanceId });
});

after(async () => {
  // `hub` is whichever instance is live at the end (the restarted one); stop() is idempotent per
  // object, and the box is stopped last — it outlived every hub restart by design.
  for (const srv of [box, hub]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: already stopped */ }
  }
  box = null;
  hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function hubLogTail(n = 2500) {
  try { return hub && hub.getLog ? hub.getLog().slice(-n) : '(no hub)'; } catch { return '(hub log unavailable)'; }
}

function boxLogTail(n = 1500) {
  try { return box && box.getLog ? box.getLog().slice(-n) : '(no box)'; } catch { return '(box log unavailable)'; }
}

/**
 * The catalog poll: the restarted hub's OWN merged list, until every id is back as a reachable box row.
 * Bounded by `timeoutMs` and never a bare sleep — the list request itself is the probe.
 */
function waitForBoxRows(ws, ids, label) {
  return waitFor(async () => {
    const reply = await hubList(ws);
    const rows = Array.isArray(reply.sessions) ? reply.sessions : [];
    const found = new Map();
    for (const id of ids) {
      const row = rows.find((r) => r && r.id === id);
      if (row) found.set(id, row);
    }
    if (found.size !== ids.length) return null;
    for (const row of found.values()) {
      if (row.machineHealth !== 'reachable') return null;
    }
    return { rows, found };
  }, { timeoutMs: CATALOG_DEADLINE_MS, intervalMs: POLL_INTERVAL_MS, label })
    .catch((error) => {
      throw new Error(`${error.message}\nhub log tail:\n${hubLogTail()}\nbox log tail:\n${boxLogTail()}`, { cause: error });
    });
}

/**
 * The box's CURRENT pid for an already-live session, read through the hub: a same-id create is an
 * Idempotency-Key, so the box re-answers `created` for the live session (the create test
 * pins that too) naming the session's current process. Sampling BEFORE and AFTER a restart is what makes
 * the two pids comparable — a hosted PTY re-points `ptyProcess.pid` once, early, so a sample taken
 * long after the spawn is the settled truth on both sides of the restart.
 */
async function boxPidViaReAnswer(t, ws, id) {
  const { frame } = await createOnBox(t, liveCreateFrame({ id }), `the box's idempotent re-answer for ${id}`, ws);
  assert.equal(frame.type, 'created',
    `the box must re-answer \`created\` for the already-live ${id}: ${JSON.stringify(frame)}\nhub log tail:\n${hubLogTail()}`);
  assert.ok(Number.isInteger(frame.pid) && frame.pid > 0,
    `the box's re-answer names a live pid for ${id}: ${JSON.stringify(frame).slice(0, 300)}`);
  return frame.pid;
}

/** The box process is still alive under this pid (ESRCH ⇒ it is gone). */
function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

/** A fresh hub socket attaches to `id` and the box's relayed keyframe arrives. */
async function attachAndAwaitKeyframe(t, id) {
  const sock = await openHubSocket(t);
  const frames = recordSessionFrames(sock, [id]);
  sock.send(JSON.stringify({ type: 'attach', id }));
  const frame = await waitFor(() => frames.find((m) => m.type === 'frame' || m.type === 'snapshot'), {
    timeoutMs: KEYFRAME_DEADLINE_MS,
    intervalMs: 50,
    label: `the box's keyframe for ${id} relayed to the hub socket after the restart`,
  }).catch((error) => {
    throw new Error(`${error.message}; frames received: ${JSON.stringify(frames.map((m) => m.type)).slice(0, 300)}`
      + `\nhub log tail:\n${hubLogTail()}\nbox log tail:\n${boxLogTail()}`, { cause: error });
  });
  return { sock, frame, frames };
}

/** The raw `ui_*` settings bytes, read the way the client's `loadPrefs` reads them. */
async function readUiPrefs() {
  const res = await api(hub, 'GET', '/api/settings?prefix=ui_');
  assert.equal(res.status, 200, `GET /api/settings?prefix=ui_: ${res.status} ${res.text.slice(0, 300)}`);
  assert.ok(res.body && typeof res.body === 'object', `the ui_ settings payload must be an object: ${res.text.slice(0, 300)}`);
  return res.body;
}

/** The restart primitive: stop the hub, boot the SAME data dir on the SAME port, rebind the fixture. */
async function restartHub() {
  const port = hub.port;
  await hub.stop();
  hub = await startServer({ dataDir: hubDir, env: { ...hostEnv(HUB_TAG), ...RESTARTED_SWEEP_ENV }, port });
  hubWsUrl = `ws://127.0.0.1:${hub.port}`;
  configureRemotePair({ wsUrl: hubWsUrl });
  return hub;
}

test('(live): a hub restart never touches a box-owned session — the hub re-lists it, re-attaches to it, keeps the tab order, and the box pid is unchanged', async (t) => {
  const ids = [
    'wp4-restart-session-0000-0000000001',
    'wp4-restart-session-0000-0000000002',
    'wp4-restart-session-0000-0000000003',
  ];
  const activeId = ids[1];
  const ws = await openHubSocket(t);

  // --- 1. THREE sessions created ON THE BOX through the hub's socket -------------------------
  const createdPids = new Map();
  for (const id of ids) {
    const { frame } = await createOnBox(t, liveCreateFrame({ id, label: `wp4 restart ${id.slice(-4)}` }),
      `the box session ${id}`, ws);
    assert.equal(frame.type, 'created',
      `fixture: the box session ${id} must exist before the hub restart: ${JSON.stringify(frame)}\nhub log tail:\n${hubLogTail()}`);
    assert.equal(frame.machine, boxInstanceId, `fixture: ${id} was created on the box`);
    assert.ok(Number.isInteger(frame.pid) && frame.pid > 0, `the box names a live pid for ${id}`);
    createdPids.set(id, frame.pid);
  }

  // What the BOX holds for each id, read while the hub is still up (the pid check re-reads it after).
  // Wait for the STAMPED row, not merely a row: the create's explicit-title stub (db.js
  // setSessionTitleNew, on the urgent db-owner lane) can INSERT OR IGNORE a bare row whose
  // execution_host_instance_id is the column default '' before the create's own upsertSession
  // stamps it — same race remote-machine-create.test.js's local-create check waits out.
  const rowsBefore = new Map();
  for (const id of ids) {
    const row = await waitFor(() => {
      const r = readSessionRow(boxDir, id);
      return r && r.execution_host_instance_id ? r : null;
    }, {
      timeoutMs: HANG_GUARD_MS, intervalMs: 100, label: `fixture: the box's ctm_sessions row for ${id} with its execution host stamped`,
    });
    assert.ok(row, `fixture: the box owns a ctm_sessions row for ${id}`);
    rowsBefore.set(id, row);
  }

  // --- 2. the tab order, written exactly as the browser's savePref does ----------------------
  // The client PUTs `{ ['ui_' + key]: value }` to /api/settings (`X-CTM-Client-Id` only tells the
  // server which socket NOT to echo the broadcast to, so it is not needed for the write itself).
  const tabOrder = [ids[0], ids[1], ids[2]];
  const putSettings = await api(hub, 'PUT', '/api/settings', { ui_tab_order: tabOrder, ui_active_session: activeId });
  assert.equal(putSettings.status, 200, `PUT /api/settings (ui_tab_order/ui_active_session): ${putSettings.status} ${putSettings.text.slice(0, 300)}`);
  const uiBefore = await readUiPrefs();
  assert.deepEqual(uiBefore.ui_tab_order, tabOrder, `the tab order must round-trip before the restart: ${JSON.stringify(uiBefore).slice(0, 300)}`);
  assert.equal(uiBefore.ui_active_session, activeId, `the active session must round-trip before the restart: ${JSON.stringify(uiBefore).slice(0, 300)}`);
  // READ-SEAM CONTRACT: the PUT must have BOTH written the tab order and captured the local
  // saved-tab owner hints — and the read must come back through the request-safe seam (the published
  // snapshot), not a raw main-thread SQLite statement, which is what made this PUT answer 202
  // `remote_tab_hints_malformed` before the fix. A hint carrying the three saved ids and the box as
  // their owner is exactly what makes the demand restorable after the restart.
  const hintEnvelope = uiBefore.ui_remote_tab_owners;
  assert.ok(hintEnvelope && hintEnvelope.v === 1 && Array.isArray(hintEnvelope.tabs),
    `the owner hints must be persisted as a valid v1 envelope: ${JSON.stringify(hintEnvelope).slice(0, 300)}`);
  assert.deepEqual(hintEnvelope.tabs.map((tab) => tab.id).sort(), [...tabOrder].sort(),
    `every saved tab must carry an owner hint: ${JSON.stringify(hintEnvelope).slice(0, 300)}`);
  assert.ok(hintEnvelope.tabs.every((tab) => tab.machineInstanceId === boxInstanceId),
    `each hint names the box that owns the session: ${JSON.stringify(hintEnvelope).slice(0, 300)}`);
  t.diagnostic(`read-seam CONFIRMED: PUT persisted ${hintEnvelope.tabs.length} owner hints for ${boxInstanceId}.`);

  // --- 3. the relay works BEFORE the restart (the control for the post-restart attach) --------
  const preRestart = await attachAndAwaitKeyframe(t, ids[0]);
  t.diagnostic(`control: before the restart the hub relayed ${preRestart.frame.type} for ${ids[0]}.`);

  // The pre-restart catalog rows: the WHOLE box row (the post-restart list compares key sets against these).
  const beforeRows = await waitForBoxRows(ws, ids, `the pre-restart hub list carrying ${ids.join(', ')} as reachable box rows`);
  const keySetsBefore = new Map(ids.map((id) => [id, Object.keys(beforeRows.found.get(id)).sort()]));
  // The box's settled pid per session, sampled through the hub (the first pid sample).
  const pidsBefore = new Map();
  for (const id of ids) pidsBefore.set(id, await boxPidViaReAnswer(t, ws, id));

  // --- 4-8: restart the hub, then re-prove the contract ----------------------
  for (const round of [1, 2]) {
    await restartHub();
    t.diagnostic(`round ${round}: the hub was restarted on ${hubWsUrl}; the box was never stopped.`);

    // The mirror rows return through the machine sweep + catalog fetch.
    const hubWs = await openHubSocket(t);
    const after = await waitForBoxRows(hubWs, ids,
      `catalog (round ${round}): the restarted hub's list carrying ${ids.join(', ')} with machineHealth=reachable`);
    for (const id of ids) {
      const row = after.found.get(id);
      assert.equal(row.machine, boxInstanceId, `(round ${round}): ${id} is tagged with the owning box: ${JSON.stringify(row).slice(0, 300)}`);
      assert.notEqual(row.machine, hubInstanceId, `(round ${round}): the hub never claims a box session as its own`);
      // A non-empty chip name, not a literal: the restarted hub runs its first machine sweep, and
      // the sweep adopts the BOX's own manifest display name (lib/machine-registry.js `_machineView`
      // prefers the cached manifest over the registration label). Pinning the literal would pin the
      // registration label, which the pre-restart hub shows only because its quiet sweep never ran.
      assert.equal(typeof row.machineName, 'string', `(round ${round}): ${id} carries a machine name: ${JSON.stringify(row).slice(0, 300)}`);
      assert.ok(row.machineName.length > 0, `(round ${round}): ${id}'s machine name is non-empty: ${JSON.stringify(row).slice(0, 300)}`);
      // The WHOLE box row, not the degraded allowlist: the restarted hub re-fetched the same keys.
      assert.deepEqual(Object.keys(row).sort(), keySetsBefore.get(id),
        `catalog (round ${round}): ${id}'s row must carry the SAME key set as before the restart`
        + ` (not a degraded allowlist); before=${JSON.stringify(keySetsBefore.get(id))} after=${JSON.stringify(Object.keys(row).sort())}`);
      for (const field of ['subagent_pick', 'lead_route', 'model_state']) {
        if (Object.prototype.hasOwnProperty.call(beforeRows.found.get(id), field)) {
          assert.ok(Object.prototype.hasOwnProperty.call(row, field),
            `(round ${round}): the box reported \`${field}\` for ${id} before the restart, so the row must carry it after`);
        }
      }
    }
    t.diagnostic(`catalog (round ${round}) CONFIRMED: ${ids.length} box rows are back with machineHealth=reachable and the pre-restart key set`
      + ` (key count ${keySetsBefore.get(ids[0]).length}; machineName before=${JSON.stringify(beforeRows.found.get(ids[0]).machineName)}`
      + ` after=${JSON.stringify(after.found.get(ids[0]).machineName)}).`);

    // The tab order survives the restart, byte for byte.
    const uiAfter = await readUiPrefs();
    assert.deepEqual(uiAfter.ui_tab_order, uiBefore.ui_tab_order,
      `tab order (round ${round}): ui_tab_order must be unchanged by the hub restart;`
      + ` before=${JSON.stringify(uiBefore.ui_tab_order)} after=${JSON.stringify(uiAfter.ui_tab_order)}`);
    assert.equal(uiAfter.ui_active_session, uiBefore.ui_active_session,
      `active session (round ${round}): ui_active_session must be unchanged by the hub restart;`
      + ` before=${JSON.stringify(uiBefore.ui_active_session)} after=${JSON.stringify(uiAfter.ui_active_session)}`);
    t.diagnostic(`tab order + active session (round ${round}) CONFIRMED: byte-equal across the restart.`);

    // A NEW attach for a mirror id is relayed to the box and gets its keyframe; a keystroke
    // typed into it reaches the box PTY and the box's echo comes back (as in the create test).
    const first = await attachAndAwaitKeyframe(t, ids[0]);
    const third = await attachAndAwaitKeyframe(t, ids[2]);
    const marker = `wp4-restart-marker-r${round}`;
    first.sock.send(JSON.stringify({ type: 'input', id: ids[0], sessionId: ids[0], data: `${marker}\n` }));
    const echo = await waitFor(() => first.frames.find((m) => m.type === 'frame' && JSON.stringify(m).includes(marker)), {
      timeoutMs: KEYFRAME_DEADLINE_MS,
      intervalMs: 50,
      label: `attach (round ${round}): the box PTY echo of the relayed keystroke for ${ids[0]}`,
    }).catch((error) => {
      throw new Error(`${error.message}; frames received: ${JSON.stringify(first.frames.map((m) => m.type)).slice(0, 300)}`
        + `\nhub log tail:\n${hubLogTail()}\nbox log tail:\n${boxLogTail()}`, { cause: error });
    });
    assert.ok(echo, `(round ${round}): the box echoed the relayed keystroke: ${JSON.stringify(echo).slice(0, 300)}`);
    assert.equal(readSessionRow(hubDir, ids[0]), null,
      `(round ${round}): a relayed box session still never becomes a hub-local row`);
    t.diagnostic(`attach (round ${round}) CONFIRMED: attach ${ids[0]} -> ${first.frame.type}, attach ${ids[2]} -> ${third.frame.type},`
      + ` and "${marker}" came back from the box PTY.`);

    // The box's session process is the SAME pid; its rows are unchanged.
    for (const id of ids) {
      const rowAfter = readSessionRow(boxDir, id);
      assert.ok(rowAfter, `(round ${round}): the box still owns ${id} after the hub restart`);
      for (const field of ['id', 'execution_host_instance_id', 'origin_instance_id', 'created_at']) {
        assert.equal(rowAfter[field], rowsBefore.get(id)[field],
          `(round ${round}): the box's ${field} for ${id} must be unchanged by a HUB restart`);
      }
      const pidAfter = await boxPidViaReAnswer(t, hubWs, id);
      assert.equal(pidAfter, pidsBefore.get(id),
        `pids (round ${round}): the box's session pid for ${id} must be unchanged across the hub restart`
        + ` (before=${pidsBefore.get(id)}, from the created frame=${createdPids.get(id)}, after=${pidAfter})`);
      assert.ok(pidIsAlive(pidAfter),
        `(round ${round}): the box session process ${pidAfter} for ${id} is still running after the restart`);
    }
    t.diagnostic(`pids (round ${round}) CONFIRMED: the three box pids are unchanged and alive`
      + ` (${ids.map((id) => `${id.slice(-4)}=${pidsBefore.get(id)}`).join(', ')}).`);

    // No duplicate rows for a session that survived a restart.
    const listedIds = after.rows.map((row) => row && row.id).filter(Boolean);
    for (const id of ids) {
      assert.equal(listedIds.filter((listed) => listed === id).length, 1,
        `(round ${round}): ${id} must be listed exactly once after the restart: ${JSON.stringify(listedIds).slice(0, 400)}`);
    }
    assert.equal(new Set(listedIds).size, listedIds.length,
      `(round ${round}): the merged hub list has no duplicate session id: ${JSON.stringify(listedIds).slice(0, 400)}`);
  }

  t.diagnostic('CONFIRMED: two consecutive hub restarts left the box sessions running, re-listed (whole rows, reachable),'
    + ' re-attachable (keyframe + echoed keystroke), with the tab order byte-identical and no duplicate rows.');
});

// ---------------------------------------------------------------------------------------------
// The local saved-tab OWNER HINTS (`lib/remote-tab-interests.js`).
//
// The live test above proves the CONTRACT — a restarted hub re-lists its box rows. These focused
// cases pin the MECHANISM that makes it possible without ambient polling: the local hint capture,
// and the demand restore a BROWSER's list reply triggers. They run against fake deps and causal
// deferred promises: no sleeps, no timers, no wall-clock thresholds — the injected monotonic clock
// is a number the test moves by hand.
// ---------------------------------------------------------------------------------------------

/** A promise plus its settle functions — the causal barrier these cases use instead of a sleep. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * The smallest honest fake of the composition root's deps: a mutable roster/hint/intent world, one
 * probe gate the test can hold open, and recorders for every network turn.
 */
function fakeTabInterests(overrides) {
  const state = {
    saved: [],
    hints: null,
    machines: new Map(),
    locals: new Set(),
    mirrors: new Map(),
    grants: new Set(),
    probes: [],
    fetches: [],
    acquires: [],
    releases: [],
    writes: [],
    reports: [],
    now: 0,
    active: 0,
    maxActive: 0,
    probeGate: null,
    writeGate: null,
    closures: [],
    activeWrites: 0,
    maxWrites: 0,
    persisted: null,
    // Causal start signals: the module publishes its promise chain BEFORE the body runs, so a test
    // that needs to observe the first probe/write waits on these instead of counting microtasks.
    probeStarted: deferred(),
    writeStarted: deferred(),
  };
  const deps = {
    readSavedTabOrder: () => state.saved,
    readOwnerHints: () => state.hints,
    writeOwnerHints: async (payload) => {
      state.writes.push(payload);
      state.persisted = payload;
      if (state.writeGate) await state.writeGate;
      state.hints = payload;
    },
    getMirrorSessionMachine: (id) => (state.mirrors.has(id) ? { machineInstanceId: state.mirrors.get(id) } : null),
    getLocalSession: (id) => (state.locals.has(id) ? { id } : undefined),
    findMachine: (instanceId) => state.machines.get(instanceId) || null,
    hasKnownReachGrant: (instanceId) => state.grants.has(instanceId),
    fetchCatalog: async (instanceId) => { state.fetches.push(instanceId); return { ok: true, rowCount: 1 }; },
    probeOwner: async (row) => {
      state.probeStarted.resolve(true);
      state.probes.push(row.instanceId);
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      try {
        if (state.probeGate) await state.probeGate;
        return { ok: true };
      } finally {
        state.active -= 1;
      }
    },
    acquireLinkPurpose: (row) => {
      state.acquires.push(row.instanceId);
      const release = () => { state.releases.push(row.instanceId); return true; };
      // `live` models the injected ROOT check (this module's own link for the owner, not closed,
      // `bridge` still held); a test flips it to false to simulate an external link close.
      release.live = true;
      state.closures.push(release);
      return { release };
    },
    releaseLinkPurpose: (release) => release(),
    isLinkPurposeLive: (release) => release.live === true,
    now: () => state.now,
    report: (stage, detail) => state.reports.push([stage, detail]),
  };
  Object.assign(deps, typeof overrides === 'function' ? overrides(state) : overrides);
  // ONE instrumentation wrapper around whatever writer a test installed: concurrency is measured for
  // EVERY actual writer (default or overridden), so an override can never silently bypass it.
  const innerWriteOwnerHints = deps.writeOwnerHints;
  deps.writeOwnerHints = async (payload) => {
    state.writeStarted.resolve(true);
    state.activeWrites += 1;
    state.maxWrites = Math.max(state.maxWrites, state.activeWrites);
    try {
      await innerWriteOwnerHints(payload);
    } finally {
      state.activeWrites -= 1;
    }
  };
  return { state, deps, interests: createRemoteTabInterests(deps) };
}

/** Register `owners` as enabled machines and give each saved id a hint naming one of them. */
function withOwners(state, owners) {
  for (const owner of owners) {
    state.machines.set(owner, { instanceId: owner, displayName: owner, enabled: true, url: `http://${owner}` });
  }
  state.saved = owners.map((owner, index) => `s${index}`);
  state.hints = { v: 1, tabs: owners.map((owner, index) => ({ id: `s${index}`, machineInstanceId: owner })) };
}

test('capture persists ONE versioned local hint per saved remote tab — a local id wins, a stale or unregistered owner is pruned', async () => {
  const { state, interests } = fakeTabInterests();
  state.saved = ['s1', 's2', 's3', 's4', 's5'];
  state.mirrors.set('s1', 'M1');
  state.mirrors.set('s2', 'M1');
  state.mirrors.set('s3', 'M2'); // M2 is NOT registered below: the owner is filtered, never written
  state.locals.add('s4'); // this hub holds s4 itself — it is never a remote hint
  state.machines.set('M1', { instanceId: 'M1', displayName: 'box one', enabled: true });
  state.hints = { v: 1, tabs: [{ id: 's5', machineInstanceId: 'M1' }, { id: 'closed-tab', machineInstanceId: 'M1' }] };

  const result = await interests.capture();
  assert.deepEqual(result, { ok: true, count: 3, owners: ['M1'] },
    `capture must resolve only the CURRENT saved ids: ${JSON.stringify(result)}`);
  assert.equal(interests.SETTING_KEY, 'ui_remote_tab_owners', 'the ONE local settings key this module owns');
  assert.equal(state.writes.length, 1, 'exactly ONE setting write per capture — never a per-tab key');
  assert.deepEqual(state.writes[0], { v: 1, tabs: [
    { id: 's1', machineInstanceId: 'M1' },
    { id: 's2', machineInstanceId: 'M1' },
    { id: 's5', machineInstanceId: 'M1' },
  ] }, `the persisted envelope is ids + owners only: ${JSON.stringify(state.writes[0])}`);
  const encoded = JSON.stringify(state.writes[0]);
  assert.ok(!/https?:|token|bearer|@/i.test(encoded), `a hint carries no URL or credential: ${encoded}`);
});

test('capture refuses malformed, oversized and write-failed input — partial, and never a guessed owner', async () => {
  const malformed = fakeTabInterests();
  malformed.state.saved = { nope: true };
  assert.deepEqual(await malformed.interests.capture(),
    { ok: false, code: 'remote_tab_hints_malformed', partial: true });
  assert.equal(malformed.state.writes.length, 0, 'a refused capture never writes');

  const nonString = fakeTabInterests();
  nonString.state.saved = ['ok-id', 42];
  assert.equal((await nonString.interests.capture()).code, 'remote_tab_hints_malformed');

  const overflow = fakeTabInterests();
  overflow.state.saved = Array.from({ length: MAX_SAVED_IDS + 1 }, (_, i) => `s${i}`);
  assert.deepEqual(await overflow.interests.capture(),
    { ok: false, code: 'remote_tab_hints_overflow', partial: true });

  const oversize = fakeTabInterests();
  oversize.state.saved = Array.from({ length: MAX_SAVED_IDS }, (_, i) => `s${String(i).padStart(190, '0')}`);
  oversize.state.machines.set('M1', { instanceId: 'M1', enabled: true });
  for (const id of oversize.state.saved) oversize.state.mirrors.set(id, 'M1');
  assert.deepEqual(await oversize.interests.capture(),
    { ok: false, code: 'remote_tab_hints_oversize', partial: true });
  assert.equal(oversize.state.writes.length, 0, 'an oversized envelope is refused, never truncated');

  const failed = fakeTabInterests(() => ({ writeOwnerHints: async () => { throw new Error('disk on fire'); } }));
  failed.state.saved = ['s1'];
  failed.state.mirrors.set('s1', 'M1');
  failed.state.machines.set('M1', { instanceId: 'M1', enabled: true });
  // A valid stored envelope that is NOT what this capture would write (it still lists a closed tab),
  // so the write is really attempted — and refused.
  failed.state.hints = { v: 1, tabs: [{ id: 's1', machineInstanceId: 'M1' }, { id: 'closed-tab', machineInstanceId: 'M1' }] };
  assert.deepEqual(await failed.interests.capture(),
    { ok: false, code: 'remote_tab_hints_write_failed', partial: true });
  assert.deepEqual(failed.state.hints, { v: 1, tabs: [{ id: 's1', machineInstanceId: 'M1' }, { id: 'closed-tab', machineInstanceId: 'M1' }] },
    'a refused write keeps the previous valid persisted state');
});

test('capture awaits the injected writer — the save is only a success once the hint row is persisted', async () => {
  const gate = deferred();
  const { state, interests } = fakeTabInterests((s) => ({
    writeOwnerHints: async (payload) => { await gate.promise; s.writes.push(payload); s.hints = payload; },
  }));
  state.saved = ['s1'];
  state.mirrors.set('s1', 'M1');
  state.machines.set('M1', { instanceId: 'M1', enabled: true });
  state.hints = null; // nothing persisted yet: this capture must really reach the writer

  let settled = false;
  const pending = interests.capture().then((result) => { settled = true; return result; });
  assert.equal(settled, false, 'capture must not resolve before the writer has completed');
  assert.equal(state.writes.length, 0);
  gate.resolve();
  assert.deepEqual(await pending, { ok: true, count: 1, owners: ['M1'] });
});

test('restore demands only the saved owners, deduped, then serves a repeated list from cache', async () => {
  const { state, interests } = fakeTabInterests();
  state.saved = ['s1', 's2', 's3'];
  state.hints = { v: 1, tabs: [
    { id: 's1', machineInstanceId: 'M1' },
    { id: 's2', machineInstanceId: 'M1' }, // the same owner twice: ONE demand
    { id: 's3', machineInstanceId: 'M2' },
  ] };
  state.machines.set('M1', { instanceId: 'M1', displayName: 'one', enabled: true, url: 'http://one' });
  state.machines.set('M2', { instanceId: 'M2', displayName: 'two', enabled: true, url: 'http://two' });

  const first = await interests.restore();
  assert.deepEqual(state.probes, ['M1', 'M2'], 'each distinct owner is probed exactly once');
  assert.deepEqual(state.fetches, ['M1', 'M2'], 'and its exact-id catalog fetched exactly once');
  assert.deepEqual(state.acquires, ['M1', 'M2'], 'each owner holds the existing bridge purpose');
  assert.equal(first.dispatched, 2);

  const second = await interests.restore();
  assert.equal(second.cached, true, 'an unchanged, fully-restored owner set is served from cache');
  assert.equal(state.probes.length, 2, 'a repeated list never re-polls a successful current owner');
  assert.equal(state.fetches.length, 2);
});

test('no saved tab and no hint costs zero network, even with a 100-machine roster', async () => {
  const empty = fakeTabInterests();
  for (let i = 0; i < 100; i += 1) empty.state.machines.set(`M${i}`, { instanceId: `M${i}`, enabled: true });
  const noTabs = await empty.interests.restore();
  assert.deepEqual([noTabs.owners.length, empty.state.probes.length, empty.state.fetches.length], [0, 0, 0]);

  const savedNoHint = fakeTabInterests();
  savedNoHint.state.saved = ['s1', 's2'];
  savedNoHint.state.machines.set('M1', { instanceId: 'M1', enabled: true });
  const noHint = await savedNoHint.interests.restore();
  assert.deepEqual([noHint.owners.length, savedNoHint.state.probes.length, savedNoHint.state.fetches.length], [0, 0, 0],
    'a saved id with no owner hint is never guessed at');

  const localsOnly = fakeTabInterests();
  localsOnly.state.saved = ['s1'];
  localsOnly.state.hints = { v: 1, tabs: [{ id: 's1', machineInstanceId: 'M1' }] };
  localsOnly.state.machines.set('M1', { instanceId: 'M1', enabled: true });
  localsOnly.state.locals.add('s1'); // this hub holds s1 itself: local always wins
  const localWins = await localsOnly.interests.restore();
  assert.deepEqual([localWins.owners.length, localsOnly.state.probes.length, localsOnly.state.acquires.length], [0, 0, 0]);
});

test('simultaneous list replies coalesce onto one restore, and at most four owners are probed at once', async () => {
  const { state, interests } = fakeTabInterests();
  withOwners(state, ['M1', 'M2', 'M3', 'M4', 'M5', 'M6']);
  const gate = deferred();
  state.probeGate = gate.promise;

  const first = interests.restore();
  const second = interests.restore();
  assert.equal(first, second, 'concurrent restore calls coalesce onto the in-flight run');
  await state.probeStarted.promise; // causal barrier: the first probe is really in flight
  assert.deepEqual(state.probes, ['M1', 'M2', 'M3', 'M4'], 'at most four owners are in flight');
  gate.resolve();
  const result = await first;
  assert.equal(state.maxActive, 4, 'never more than four owner restoration tasks at once');
  assert.deepEqual(state.probes, ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'], 'the bounded queue drains');
  assert.equal(result.restored.length, 6);
});

test('a revocation that lands before dispatch fences the queued owners', async () => {
  const { state, interests } = fakeTabInterests();
  withOwners(state, ['M1', 'M2', 'M3', 'M4', 'M5', 'M6']);
  const gate = deferred();
  state.probeGate = gate.promise;

  const pending = interests.restore();
  await state.probeStarted.promise; // causal barrier: the first probe is really in flight
  assert.deepEqual(state.probes, ['M1', 'M2', 'M3', 'M4']);
  // The user closes M5's and M6's tabs while the first four probes are still open.
  state.saved = ['s0', 's1', 's2', 's3'];
  state.hints = { v: 1, tabs: state.hints.tabs.slice(0, 4) };
  gate.resolve();
  await pending;
  assert.deepEqual(state.probes, ['M1', 'M2', 'M3', 'M4'],
    'a revoked owner is never dialled, even when its task was already queued');
});

test('removing a saved owner releases only this module\'s own hold', async () => {
  const { state, interests } = fakeTabInterests();
  withOwners(state, ['M1', 'M2']);
  await interests.restore();
  assert.deepEqual(state.acquires, ['M1', 'M2']);
  assert.deepEqual(state.releases, []);

  state.saved = ['s0'];
  state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] };
  await interests.restore();
  assert.deepEqual(state.releases, ['M2'], 'the dropped owner\'s own hold is released');
  assert.deepEqual(state.acquires, ['M1', 'M2'], 'the surviving owner\'s hold is never re-acquired or dropped');
  assert.deepEqual(state.fetches, ['M1', 'M2'], 'the surviving owner is not re-polled for an unchanged intent');
});

test('a failed owner keeps no hold and is retried no sooner than 15 s on the injected clock', async () => {
  const { state, interests } = fakeTabInterests(() => ({ probeOwner: async () => ({ ok: false, code: 'machine_unreachable' }) }));
  withOwners(state, ['M1']);

  const first = await interests.restore();
  assert.equal(first.ok, false);
  assert.deepEqual(state.acquires, [], 'a failed owner never retains a hold');
  assert.deepEqual(state.fetches, [], 'and is never fetched');

  state.now = 14_999;
  assert.equal((await interests.restore()).dispatched, 0, 'inside the fixed 15 s backoff there is no new dial');
  state.now = 15_000;
  assert.equal((await interests.restore()).dispatched, 1, 'the injected monotonic clock re-arms the retry — no timer');
});

/**
 * An envelope whose serialization is EXACTLY `target` bytes. Ids stay ASCII and within the strict
 * caps (session <= 200, machine <= 160), so the state is structurally valid and only the byte bound
 * decides — which is the point of the case. The per-tab cost is well under the 159-byte pad window,
 * so some iteration lands exactly on the target.
 */
function envelopeOfExactBytes(target, padChar = 'x') {
  const tabs = [];
  for (let i = 0; i < 4000; i += 1) {
    const id = `s${String(i).padStart(4, '0')}${'y'.repeat(60)}`;
    const candidate = [...tabs, { id, machineInstanceId: 'M1' }];
    const size = Buffer.byteLength(JSON.stringify({ v: 1, tabs: candidate }), 'utf8');
    const pad = target - size;
    if (pad >= 0 && pad <= 158) {
      return { v: 1, tabs: [...tabs, { id, machineInstanceId: `M1${padChar.repeat(pad)}` }] };
    }
    if (size > target) throw new Error(`envelopeOfExactBytes: target ${target} is below the minimum tab cost`);
    tabs.push({ id, machineInstanceId: 'M1' });
  }
  throw new Error(`envelopeOfExactBytes: no exact size found for ${target}`);
}

test('the bounds are enforced on EVERY read — an oversized persisted state is a named refusal with zero network', async () => {
  const pad = 'x'.repeat(150);
  // 1024 tabs of ~340 bytes ≈ 348 KiB: structurally valid (ids within their caps), over the byte bound.
  const oversizedHints = { v: 1, tabs: Array.from({ length: 1024 }, (_, i) => ({ id: `s${String(i).padStart(4, '0')}${pad}`, machineInstanceId: `M1${pad}` })) };
  const hintsState = fakeTabInterests();
  withOwners(hintsState.state, ['M1']);
  hintsState.state.hints = oversizedHints;
  const hintsRefused = await hintsState.interests.restore();
  assert.deepEqual([hintsRefused.ok, hintsRefused.code, hintsRefused.partial], [false, 'remote_tab_hints_oversize', true],
    'an oversized HINT state is a named partial, never a valid empty answer');
  assert.deepEqual([hintsState.state.probes.length, hintsState.state.fetches.length, hintsState.state.acquires.length], [0, 0, 0]);

  // The saved ORDER is bounded the same way, and the same refusal comes back from capture.
  const savedState = fakeTabInterests();
  withOwners(savedState.state, ['M1']);
  savedState.state.saved = Array.from({ length: 1024 }, (_, i) => `s${String(i).padStart(4, '0')}${pad}`);
  const savedRefused = await savedState.interests.restore();
  assert.deepEqual([savedRefused.ok, savedRefused.code, savedRefused.partial], [false, 'remote_tab_hints_oversize', true]);
  assert.deepEqual([savedState.state.probes.length, savedState.state.fetches.length], [0, 0]);
  assert.deepEqual(await savedState.interests.capture(), { ok: false, code: 'remote_tab_hints_oversize', partial: true });
  assert.equal(savedState.state.writes.length, 0, 'a refused capture writes nothing');
});

test('the 64 KiB bound is BYTE-exact — the boundary state is accepted, one byte more is refused, and multi-byte padding cannot hide the size', async () => {
  const boundary = envelopeOfExactBytes(MAX_ENCODED_BYTES);
  const over = envelopeOfExactBytes(MAX_ENCODED_BYTES + 1);
  assert.equal(Buffer.byteLength(JSON.stringify(boundary), 'utf8'), MAX_ENCODED_BYTES);
  assert.equal(Buffer.byteLength(JSON.stringify(over), 'utf8'), MAX_ENCODED_BYTES + 1);

  const accepted = fakeTabInterests();
  accepted.state.machines.set('M1', { instanceId: 'M1', enabled: true, url: 'http://M1' });
  accepted.state.hints = boundary;
  accepted.state.saved = boundary.tabs.map((tab) => tab.id);
  const result = await accepted.interests.restore();
  assert.deepEqual([result.ok, result.dispatched], [true, 1], 'exactly 64 KiB is inside the bound');
  assert.deepEqual(accepted.state.fetches, ['M1']);

  const refused = fakeTabInterests();
  withOwners(refused.state, ['M1']);
  refused.state.hints = over;
  assert.deepEqual(await refused.interests.restore(),
    { ok: false, code: 'remote_tab_hints_oversize', partial: true, owners: [], waiting: [], restored: [], dispatched: 0, cached: false },
    'one byte past the bound is refused in full');

  // A LENGTH-based check would accept this one: its character count is well under 64 Ki, its bytes
  // are not (150 three-byte characters per machine id). Only byte-accurate accounting refuses it.
  // 160 entries × 245 chars ≈ 39 Ki chars, but ≈ 87 KiB encoded — comfortably over the cap while the
  // character count stays under it.
  const wide = '€'.repeat(150);
  const multibyte = { v: 1, tabs: Array.from({ length: 160 }, (_, i) => ({
    id: `mb${String(i).padStart(4, '0')}${'y'.repeat(55)}`,
    machineInstanceId: `M1${wide}`,
  })) };
  const widened = multibyte.tabs[multibyte.tabs.length - 1].machineInstanceId;
  assert.ok(widened.length <= 160 && !/[\s/@]/.test(widened) && !widened.includes('://'),
    'the multi-byte state is still a structurally valid id');
  assert.ok(JSON.stringify(multibyte).length < MAX_ENCODED_BYTES, 'its character count stays under the cap');
  assert.ok(Buffer.byteLength(JSON.stringify(multibyte), 'utf8') > MAX_ENCODED_BYTES, 'its byte count does not');
  const bytesOnly = fakeTabInterests();
  withOwners(bytesOnly.state, ['M1']);
  bytesOnly.state.hints = multibyte;
  assert.equal((await bytesOnly.interests.restore()).code, 'remote_tab_hints_oversize',
    'the bound is measured in UTF-8 bytes, never in characters');
});

test('malformed persisted state is a NAMED partial refusal — never a skipped entry, never a valid empty answer', async () => {
  const variants = [
    { name: 'wrong version', hints: { v: 2, tabs: [] } },
    { name: 'open envelope shape', hints: { v: 1, tabs: [], extra: true } },
    { name: 'open entry shape', hints: { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1', extra: 1 }] } },
    { name: 'non-object entry', hints: { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }, 's1'] } },
    { name: 'conflicting duplicates', hints: { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }, { id: 's0', machineInstanceId: 'M2' }] } },
    { name: 'bad entry type', hints: { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }, { id: 42, machineInstanceId: 'M1' }] } },
    { name: 'bad saved entry', saved: ['s0', 42], hints: { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] } },
    { name: 'saved order is not an array', saved: 's0', hints: { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] } },
  ];
  for (const variant of variants) {
    const { state, interests } = fakeTabInterests();
    withOwners(state, ['M1']);
    state.machines.set('M2', { instanceId: 'M2', enabled: true });
    if (variant.hints !== undefined) state.hints = variant.hints;
    if (variant.saved !== undefined) state.saved = variant.saved;
    const result = await interests.restore();
    assert.deepEqual([result.ok, result.code, result.partial], [false, 'remote_tab_hints_malformed', true], variant.name);
    assert.deepEqual([state.probes.length, state.fetches.length, state.acquires.length], [0, 0, 0], `${variant.name}: zero network`);
    // ...and capture refuses the same state rather than writing a "cleaned" one.
    assert.equal((await interests.capture()).code, 'remote_tab_hints_malformed', variant.name);
  }
});

test('a same-id owner switch while the probe is open stops the OLD target', async () => {
  const { state, interests } = fakeTabInterests();
  withOwners(state, ['M1']);
  state.machines.set('M2', { instanceId: 'M2', enabled: true });
  const gate = deferred();
  state.probeGate = gate.promise;

  const pending = interests.restore();
  await state.probeStarted.promise; // causal barrier: the probe is really in flight (the body defers)
  assert.deepEqual(state.probes, ['M1'], 'the old target was probed');
  // The SAME saved id now resolves to a different machine: A must not be dialled on.
  state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M2' }] };
  gate.resolve();
  const result = await pending;
  // The bounded pass loop sees the plan change under it and restores M2 through the SAME chain — no
  // third list is needed (the ratified current-intent semantics). The old target is stopped, never
  // fetched and never held; the two dispatches are the two owners the one call actually attempted.
  assert.deepEqual([result.ok, result.owners, result.restored, result.dispatched], [true, ['M2'], ['M2'], 2]);
  assert.deepEqual(state.probes, ['M1', 'M2'], 'the old target was probed; the CURRENT one was too');
  assert.deepEqual(state.fetches, ['M2'], 'the old target is never fetched after the switch');
  assert.deepEqual(state.acquires, ['M2'], 'and never held — only the current owner is');

  state.probeGate = null;
  const next = await interests.restore();
  assert.deepEqual([next.ok, next.cached, next.dispatched], [true, true, 0],
    'a repeated list for the unchanged, restored intent is a zero-I/O cache pass');
  assert.deepEqual([state.probes, state.fetches, state.acquires],
    [['M1', 'M2'], ['M2'], ['M2']], 'and it costs no extra dial, fetch or hold');
});

test('a tab removed while its catalog fetch is in flight releases this module\'s own hold', async () => {
  const started = deferred();
  const gate = deferred();
  const { state, interests } = fakeTabInterests((s) => ({
    fetchCatalog: async (instanceId) => { s.fetches.push(instanceId); started.resolve(true); await gate.promise; return { ok: true, rowCount: 1 }; },
  }));
  withOwners(state, ['M1']);

  const pending = interests.restore();
  await started.promise; // a real causal signal: the fetch is in flight, the hold is taken
  assert.deepEqual(state.acquires, ['M1']);
  state.saved = []; // the user closes the tab mid-fetch
  gate.resolve();
  const result = await pending;
  // The bounded pass loop re-runs because the CURRENT plan changed under it, so the final answer
  // describes the intent that is true NOW: nothing saved ⇒ nothing to restore and zero new dials.
  // The teeth of this case are the abandoned fetch's own hold and the absence of a second dial.
  assert.deepEqual([result.owners.length, result.restored.length, result.dispatched], [0, 0, 1],
    'the revoked attempt is counted once and the current intent has nothing left to restore');
  assert.deepEqual(state.releases, ['M1'], 'the hold is released the moment its intent is gone');

  const after = await interests.restore();
  assert.deepEqual([after.owners.length, state.probes.length, state.fetches.length], [0, 1, 1], 'the empty intent costs nothing more');
});

test('a hold whose link is no longer live is pruned and re-acquired, never trusted as cached', async () => {
  const { state, interests } = fakeTabInterests();
  withOwners(state, ['M1']);

  const first = await interests.restore();
  assert.equal(first.cached, false);
  assert.deepEqual(state.acquires, ['M1']);
  assert.equal((await interests.restore()).cached, true, 'a live hold is a cache hit');

  state.closures[0].live = false; // the link was closed underneath us
  const reopened = await interests.restore();
  assert.equal(reopened.cached, false, 'a dead hold is never served from cache');
  assert.deepEqual(state.releases, ['M1'], 'the dead closure is released');
  assert.deepEqual(state.probes, ['M1', 'M1'], 'and the owner is probed again');
  assert.deepEqual(state.acquires, ['M1', 'M1'], 'a fresh hold is taken');
  assert.equal((await interests.restore()).cached, true);
  assert.equal(state.probes.length, 2, 'the re-acquired hold is a cache hit again');
});

test('a FAILED owner with no hold is pruned the moment its intent disappears (bounded bookkeeping)', async () => {
  const { state, interests } = fakeTabInterests((s) => ({
    // Record the call here too: overriding the default probe must not bypass the fake's recorder.
    probeOwner: async (row) => {
      s.probes.push(row.instanceId);
      return row.instanceId === 'M1' ? { ok: false, code: 'machine_unreachable' } : { ok: true };
    },
  }));
  withOwners(state, ['M1', 'M2']);
  await interests.restore();
  assert.deepEqual(state.probes, ['M1', 'M2']);
  assert.deepEqual(state.acquires, ['M2'], 'only the reachable owner keeps a hold');

  // Close M1's tab: the failure record must go with it, not linger.
  state.saved = ['s1'];
  state.hints = { v: 1, tabs: [{ id: 's1', machineInstanceId: 'M2' }] };
  await interests.restore();

  // M1 is intended again 1 ms later — far inside the 15 s backoff — and must still be dialled, which
  // is only possible because its stale failure record was pruned with its intent.
  state.now = 1;
  state.saved = ['s0', 's1'];
  state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }, { id: 's1', machineInstanceId: 'M2' }] };
  const third = await interests.restore();
  assert.equal(third.dispatched, 1, 'the pruned owner is retried immediately — no timer, no 15 s wait');
  assert.deepEqual(state.probes, ['M1', 'M2', 'M1']);
});

test('a capture that drops an owner releases that owner\'s own hold at once — no later list required', async () => {
  const { state, interests } = fakeTabInterests();
  withOwners(state, ['M1', 'M2']);
  await interests.restore();
  assert.deepEqual(state.acquires, ['M1', 'M2']);

  // The user closes M2's tab and the browser saves the new order: capture alone must release M2.
  state.saved = ['s0'];
  state.mirrors.set('s0', 'M1');
  const captured = await interests.capture();
  assert.deepEqual(captured, { ok: true, count: 1, owners: ['M1'] });
  assert.deepEqual(state.releases, ['M2'], 'capture releases the dropped owner\'s own hold immediately');
  assert.deepEqual(state.acquires, ['M1', 'M2'], 'and never touches the surviving owner\'s hold');
});

test('a reach-only owner whose row is temporarily absent keeps its hint and is a NAMED waiting state with zero dials', async () => {
  const { state, interests } = fakeTabInterests();
  state.saved = ['s0'];
  // The stored envelope still lists a CLOSED tab, so this capture really rewrites it — and the
  // reach-only owner's entry must survive that rewrite.
  state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }, { id: 'closed-tab', machineInstanceId: 'M1' }] };
  state.grants.add('M1'); // an ACCEPTED reach grant is still on record; its row is not (peer not re-attached)

  const captured = await interests.capture();
  assert.deepEqual(captured, { ok: true, count: 1, owners: ['M1'] },
    'a previous valid hint is KEPT while its reach row is absent — never dropped');
  assert.deepEqual(state.writes, [{ v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] }],
    'the rewrite keeps the reach-only owner and drops only the closed tab');

  const waiting = await interests.restore();
  assert.deepEqual([waiting.ok, waiting.code, waiting.partial], [false, 'remote_tab_hints_offline', true]);
  assert.deepEqual(waiting.waiting, ['M1'], 'the demand is named, not silently empty');
  assert.deepEqual([waiting.dispatched, state.probes.length, state.fetches.length, state.acquires.length], [0, 0, 0, 0],
    'a waiting owner is never a dial target');
  assert.deepEqual(interests.plan().owners, [], 'and never joins the demand set');

  // The row (and its live egress) returns: the SAME browser demand restores it.
  state.machines.set('M1', { instanceId: 'M1', enabled: true, url: 'http://M1' });
  const live = await interests.restore();
  assert.deepEqual([live.ok, live.waiting.length], [true, 0]);
  assert.deepEqual(state.fetches, ['M1']);
});

test('a stored grant never revives an owner — no grant, a disabled row, or a local session all drop the hint', async () => {
  // (a) No stored grant at all: the absent row drops the hint (no discovery, no dial).
  const forgotten = fakeTabInterests();
  forgotten.state.saved = ['s0'];
  forgotten.state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] };
  assert.deepEqual(await forgotten.interests.capture(), { ok: true, count: 0, owners: [] },
    'a forgotten grant cannot revive an owner');
  assert.deepEqual(forgotten.state.writes, [{ v: 1, tabs: [] }], 'the unreachable hint is pruned');
  const forgottenRestore = await forgotten.interests.restore();
  assert.deepEqual([forgottenRestore.waiting.length, forgottenRestore.dispatched], [0, 0]);
  assert.deepEqual([forgotten.state.probes.length, forgotten.state.fetches.length], [0, 0]);

  // (b) The row EXISTS but is disabled: the disabled row wins over a stored grant.
  const disabled = fakeTabInterests();
  disabled.state.saved = ['s0'];
  disabled.state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] };
  disabled.state.machines.set('M1', { instanceId: 'M1', enabled: false });
  disabled.state.grants.add('M1');
  assert.deepEqual(await disabled.interests.capture(), { ok: true, count: 0, owners: [] },
    'a disabled row wins over the stored grant');
  const disabledRestore = await disabled.interests.restore();
  assert.deepEqual([disabledRestore.owners.length, disabledRestore.waiting.length, disabledRestore.dispatched], [0, 0, 0],
    'a disabled row is neither demand nor a waiting target');
  assert.deepEqual([disabled.state.probes.length, disabled.state.acquires.length], [0, 0]);

  // (c) A LOCAL session always wins, even while the row is absent and the grant is on record.
  const local = fakeTabInterests();
  local.state.saved = ['s0'];
  local.state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] };
  local.state.grants.add('M1');
  local.state.locals.add('s0');
  assert.deepEqual(await local.interests.capture(), { ok: true, count: 0, owners: [] });
  const localRestore = await local.interests.restore();
  assert.deepEqual([localRestore.owners.length, localRestore.waiting.length, localRestore.dispatched], [0, 0, 0]);
});

test('a restore coalescing onto an in-flight pass for a DIFFERENT intent still dispatches the CURRENT one', async () => {
  const { state, interests } = fakeTabInterests();
  withOwners(state, ['M1']);
  state.machines.set('M2', { instanceId: 'M2', enabled: true, url: 'http://M2' });
  const gate = deferred();
  state.probeGate = gate.promise;

  const first = interests.restore(); // pass A: probes M1, held open
  await state.probeStarted.promise; // causal barrier: the probe is really in flight
  assert.deepEqual(state.probes, ['M1']);
  // The intent moves to M2 while pass A is still open; the next list call coalesces onto it.
  state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M2' }] };
  const second = interests.restore();
  assert.equal(second, first, 'the second call coalesces onto the same in-flight promise chain');
  gate.resolve();
  const result = await first;
  assert.deepEqual(state.probes, ['M1', 'M2'], 'the CURRENT owner is dispatched through the same chain');
  assert.deepEqual(state.fetches, ['M2'], 'and the stale owner is never fetched');
  assert.deepEqual([result.ok, result.restored], [true, ['M2']]);
  assert.equal(result.dispatched, 2, 'attempts accumulate across passes: two owner tasks, not one');

  const again = await interests.restore();
  assert.equal(again.cached, true, 'a repeated identical request is one cached pass');
  assert.equal(state.probes.length, 2, 'a repeated identical request costs no extra I/O');
  assert.equal(state.fetches.length, 1);
});

test('satisfaction comes from LIVE holds — a cache-clearing capture never makes a healthy owner a failure', async () => {
  const { state, interests } = fakeTabInterests();
  withOwners(state, ['M1']);
  state.mirrors.set('s0', 'M1'); // capture resolves the same owner from the CURRENT catalog lookup

  const first = await interests.restore();
  assert.deepEqual([first.ok, state.fetches.length], [true, 1]);

  const captured = await interests.capture(); // rewrites the same intent, invalidating the restore cache
  assert.equal(captured.ok, true);
  const after = await interests.restore();
  assert.deepEqual([after.ok, after.dispatched, after.cached, state.fetches.length], [true, 0, false, 1],
    'a healthy live hold satisfies the intent with zero new fetches');
  assert.deepEqual(after.restored, ['M1']);
});

test('a failed owner parked in backoff is never counted as restored, even beside a healthy hold', async () => {
  const { state, interests } = fakeTabInterests((s) => ({
    probeOwner: async (row) => {
      s.probes.push(row.instanceId);
      return row.instanceId === 'M1' ? { ok: true } : { ok: false, code: 'machine_unreachable' };
    },
  }));
  withOwners(state, ['M1', 'M2']);

  const first = await interests.restore();
  assert.deepEqual([first.ok, first.restored], [false, ['M1']], 'the healthy owner is satisfied, the failed one is not');

  state.now = 1; // far inside the 15 s backoff: no new dial is due
  const second = await interests.restore();
  assert.deepEqual([second.ok, second.dispatched, second.restored], [false, 0, ['M1']],
    'a backoff owner is never falsely green and never re-dialled');
});

test('captures serialize — one writer at a time, and the queued pass re-reads the CURRENT intent', async () => {
  const gate = deferred();
  const { state, interests } = fakeTabInterests();
  state.saved = ['s0'];
  state.mirrors.set('s0', 'M1'); // the CURRENT mapping behind intent A
  state.machines.set('M1', { instanceId: 'M1', enabled: true, url: 'http://M1' });
  state.machines.set('M2', { instanceId: 'M2', enabled: true, url: 'http://M2' });
  state.hints = null;
  state.writeGate = gate.promise; // A's write is held BEFORE its commit

  const captureA = interests.capture(); // resolves A from the CURRENT mapping, opens write #1 (held)
  await state.writeStarted.promise; // causal barrier: write #1 is really in flight (uncommitted)
  assert.equal(state.writes.length, 1, 'the first capture has reached its writer');
  // The user switches: the SAME saved id now maps to M2 in the CURRENT catalog, and the demand
  // restores M2 (taking its hold) while A's write is still pending, uncommitted.
  state.mirrors.set('s0', 'M2');
  const restored = await interests.restore();
  assert.deepEqual([restored.ok, state.acquires], [true, ['M2']]);

  const captureB = interests.capture(); // the switch's own save: queued behind write #1, never concurrent
  assert.equal(state.writes.length, 1, 'exactly one writer is ever in flight');
  assert.equal(captureB, captureA, 'both callers share the one in-flight promise — no per-call queue');
  state.writeGate = null;
  gate.resolve();
  const [resultA, resultB] = await Promise.all([captureA, captureB]);

  assert.equal(state.maxWrites, 1, 'captures serialize: one writer at a time');
  assert.equal(state.writes.length, 2, 'the queued capture actually ran');
  assert.deepEqual(state.writes[0], { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] },
    'the first capture wrote the state it read');
  assert.deepEqual(state.writes[1], { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M2' }] },
    'the queued capture re-read the CURRENT state at execution');
  assert.deepEqual(state.persisted, { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M2' }] },
    'the FINAL persisted hints describe the current intent');
  assert.ok(!state.releases.includes('M2'),
    'the old writer\'s commit (which stored its stale envelope) never releases the newer owner\'s hold');
  assert.deepEqual([resultA.ok, resultA.owners, resultB.ok, resultB.owners], [true, ['M2'], true, ['M2']],
    'every caller in the queue is answered with the final pass');
});

test('an intent that never settles is bounded to three passes and then reports a NAMED pending partial', async () => {
  const order = ['M1', 'M2', 'M3'];
  const { state, interests } = fakeTabInterests((s) => ({
    probeOwner: async (row) => {
      s.probes.push(row.instanceId);
      // Every dispatch rotates the intent, so the plan signature never settles.
      s.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: order[(order.indexOf(row.instanceId) + 1) % order.length] }] };
      return { ok: true };
    },
  }));
  for (const owner of order) state.machines.set(owner, { instanceId: owner, enabled: true, url: `http://${owner}` });
  state.saved = ['s0'];
  state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] };

  const result = await interests.restore();
  assert.deepEqual([result.ok, result.code, result.partial], [false, 'remote_tab_hints_pending', true],
    'a churning intent is reported, never polled');
  assert.deepEqual(state.probes, ['M1', 'M2', 'M3'], 'at most one dispatch per pass, at most three passes');
  assert.equal(result.dispatched, 3, 'the churn result counts every owner task it actually started');
});

test('100 coalesced captures share ONE promise and ONE writer, and the bounded follow-up writes nothing', async () => {
  const started = deferred();
  const gate = deferred();
  const { state, interests } = fakeTabInterests((s) => ({
    writeOwnerHints: async (payload) => {
      s.writes.push(payload);
      s.persisted = payload;
      if (s.writes.length === 1) started.resolve(true);
      await gate.promise;
      s.hints = payload; // the commit lands in the persisted store (exactly what production writes)
    },
  }));
  withOwners(state, ['M1']);
  state.mirrors.set('s0', 'M1');
  state.hints = null; // nothing persisted yet, so write #1 is real

  const first = interests.capture();
  await started.promise; // write #1 is genuinely in flight
  const calls = [first];
  for (let i = 0; i < 100; i += 1) calls.push(interests.capture());
  assert.equal(state.writes.length, 1, 'still exactly one writer in flight');
  gate.resolve();
  const results = await Promise.all(calls);
  assert.ok(calls.every((call) => call === first), 'every concurrent caller shares the SAME promise');
  assert.equal(state.maxWrites, 1, 'never two writers at once');
  assert.equal(state.writes.length, 1, 'the bounded follow-up re-read the same state and wrote nothing');
  assert.ok(results.every((result) => result.ok === true && result.count === 1),
    'and every caller sees the same final answer');
  assert.deepEqual(state.persisted, { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] });
});

test('a capture whose state never settles is bounded to three writes and then reports a NAMED pending partial', async () => {
  const calls = [];
  const order = ['M1', 'M2', 'M3'];
  const { state, interests } = fakeTabInterests((s) => ({
    writeOwnerHints: async (payload) => {
      s.writes.push(payload);
      s.persisted = payload;
      // Every write moves the CURRENT mapping (the catalog truth the resolver reads) AND asks for
      // another capture while this one is pending, so nothing but the pass bound can stop it.
      const current = s.mirrors.get('s0') || order[0];
      s.mirrors.set('s0', order[(order.indexOf(current) + 1) % order.length]);
      calls.push(interests.capture());
    },
  }));
  state.saved = ['s0'];
  state.mirrors.set('s0', 'M1');
  for (const owner of order) state.machines.set(owner, { instanceId: owner, enabled: true, url: `http://${owner}` });
  state.hints = null;

  const first = interests.capture();
  calls.push(first);
  const result = await first;
  assert.deepEqual([result.ok, result.code, result.partial], [false, 'remote_tab_hints_pending', true],
    'a capture that never settles is reported, never polled');
  assert.equal(state.writes.length, 3, 'the write count is bounded at three');
  assert.ok(calls.every((call) => call === first), 'there is no per-call promise queue');
  assert.equal(state.maxWrites, 1, 'one writer at a time throughout');
});

test('write elision compares the CURRENT persisted envelope, never a local memo of what this module wrote', async () => {
  const { state, interests } = fakeTabInterests();
  state.saved = ['s0'];
  state.mirrors.set('s0', 'M1'); // the CURRENT catalog mapping resolves A
  state.machines.set('M1', { instanceId: 'M1', enabled: true, url: 'http://M1' });
  state.machines.set('M2', { instanceId: 'M2', enabled: true, url: 'http://M2' });
  state.hints = null;

  const first = await interests.capture(); // writes A
  assert.deepEqual([first.ok, state.writes.length], [true, 1]);

  // An EXTERNAL writer replaces the persisted envelope with a different but VALID one (owner M2),
  // while the saved intent and the live catalog still resolve A.
  state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M2' }] };
  const second = await interests.capture();
  assert.deepEqual([second.ok, state.writes.length], [true, 2],
    'a changed CURRENT persisted envelope is rewritten — a local memo must not elide it');
  assert.deepEqual(state.writes[1], { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] },
    'and the CURRENT catalog mapping (A) is what gets written');
  assert.deepEqual(state.hints, { v: 1, tabs: [{ id: 's0', machineInstanceId: 'M1' }] });

  // A third capture finds the store already holding exactly this payload: that one elides.
  const third = await interests.capture();
  assert.deepEqual([third.ok, state.writes.length], [true, 2], 'an unchanged CURRENT envelope elides the write');
});

test('(live): an oversized tab order is a 202 partial naming its refusal, and the previous hints survive it', async () => {
  const before = await readUiPrefs();
  const originalOrder = before.ui_tab_order;
  const originalHints = before.ui_remote_tab_owners;
  assert.ok(originalHints && Array.isArray(originalHints.tabs),
    `a valid hint envelope precedes the refusal: ${JSON.stringify(originalHints).slice(0, 200)}`);
  try {
    // 1025 saved ids: one past the local bound, and SHORT so the request body stays tiny.
    const ids = Array.from({ length: 1025 }, (_, i) => `wp3e-overflow-${i}`);
    const put = await api(hub, 'PUT', '/api/settings', { ui_tab_order: ids });
    assert.equal(put.status, 202, `an oversized tab order must be a partial, not a failure: ${put.status} ${put.text.slice(0, 300)}`);
    assert.deepEqual(put.body, { ok: true, partial: true, code: 'remote_tab_hints_overflow' },
      `the partial names its refusal: ${put.text.slice(0, 300)}`);
    const after = await readUiPrefs();
    assert.deepEqual(after.ui_remote_tab_owners, originalHints,
      'a refused capture leaves the previous VALID hint envelope exactly as it was');
  } finally {
    const restored = await api(hub, 'PUT', '/api/settings', { ui_tab_order: originalOrder });
    assert.equal(restored.status, 200, `restoring the original tab order must succeed: ${restored.status} ${restored.text.slice(0, 300)}`);
  }
});

test('a capture re-entered from the writer\'s SYNCHRONOUS pre-await body coalesces instead of recursing', async () => {
  const reentrant = [];
  let depth = 0;
  const { state, interests } = fakeTabInterests((s) => ({
    // No await before the re-entrant call: this body runs synchronously inside the module's pass, so
    // the module must already have published its in-flight promise (the v29 host stack overflow).
    writeOwnerHints: async (payload) => {
      depth += 1;
      assert.ok(depth <= 3, `the pass bound must stop re-entrancy, not the stack: depth=${depth}`);
      s.writes.push(payload);
      s.hints = payload;
      reentrant.push(interests.capture());
    },
  }));
  withOwners(state, ['M1']);
  state.mirrors.set('s0', 'M1');
  state.hints = null; // nothing persisted yet: this capture must really reach the writer

  const first = interests.capture();
  const result = await first;
  assert.equal(result.ok, true);
  assert.ok(reentrant.length >= 1, 'the writer really did re-enter');
  assert.ok(reentrant.every((call) => call === first), 'every re-entrant call coalesces onto the SAME promise');
  assert.ok(state.writes.length <= 3, 'bounded by MAX_CAPTURE_PASSES, never unbounded');
  assert.equal(state.maxWrites, 1, 'still one writer at a time');
});

test('a restore re-entered from the probe\'s SYNCHRONOUS pre-await body coalesces instead of recursing', async () => {
  const reentrant = [];
  let depth = 0;
  const { state, interests } = fakeTabInterests((s) => ({
    probeOwner: async (row) => {
      depth += 1;
      assert.ok(depth <= 4, `the pass bound must stop re-entrancy, not the stack: depth=${depth}`);
      s.probes.push(row.instanceId);
      reentrant.push(interests.restore()); // synchronous, before this probe ever awaits
      return { ok: true };
    },
  }));
  withOwners(state, ['M1']);

  const first = interests.restore();
  const result = await first;
  assert.equal(result.ok, true);
  assert.ok(reentrant.length >= 1, 'the probe really did re-enter');
  assert.ok(reentrant.every((call) => call === first), 'every re-entrant call coalesces onto the SAME chain');
  assert.equal(depth, 1, 'the owner was dispatched exactly once');
  assert.equal(result.dispatched, 1, 'and counted exactly once');
});

test('the production lookup seam prefers the RAW current-create owner, so a disabled current owner never falls back to a stale hint', async () => {
  // The EXACT order 03.js wires: raw current-create entry first, then the catalog getter.
  const world = { create: new Map(), catalog: new Map() };
  const lookup = createMirrorSessionLookup({
    getLocalMirrorSession: (id) => world.create.get(id) || null,
    getCatalogMirrorSession: (id) => world.catalog.get(id) || null,
  });
  const build = () => {
    const { state, interests } = fakeTabInterests((s) => ({
      getMirrorSessionMachine: (id) => {
        const entry = lookup(id);
        if (entry) s.mirrors.set(id, entry.machineInstanceId); // record what the seam resolved
        return entry;
      },
    }));
    state.saved = ['s0'];
    state.hints = { v: 1, tabs: [{ id: 's0', machineInstanceId: 'A' }] }; // a STALE hint owner
    state.machines.set('A', { instanceId: 'A', enabled: true, url: 'http://A' });
    state.machines.set('B', { instanceId: 'B', enabled: false }); // the CURRENT create owner, DISABLED
    world.create.set('s0', { machineInstanceId: 'B' });
    return { state, interests };
  };

  // (1) The raw current-create entry wins the lookup; B is DISABLED, so nothing is dialled — and the
  // stale hint owner A is never dialled either.
  const disabled = build();
  const captured = await disabled.interests.capture();
  assert.deepEqual(captured, { ok: true, count: 0, owners: [] },
    'a known current owner that is disabled yields NO owner — never the stale hint');
  const restored = await disabled.interests.restore();
  assert.deepEqual([restored.owners.length, restored.waiting.length, restored.dispatched], [0, 0, 0]);
  assert.deepEqual([disabled.state.probes.length, disabled.state.acquires.length, disabled.state.fetches.length], [0, 0, 0],
    'no A dial, no A hold, no A fetch');

  // (2) An ENABLED current owner wins outright.
  const enabled = build();
  enabled.state.machines.set('B', { instanceId: 'B', enabled: true, url: 'http://B' });
  const live = await enabled.interests.restore();
  assert.deepEqual([live.ok, live.restored], [true, ['B']], 'the ordinary current owner is what gets dialled');
  assert.deepEqual(enabled.state.fetches, ['B']);

  // (3) A LOCAL session still wins over the raw create entry.
  const local = build();
  local.state.locals.add('s0');
  assert.deepEqual(await local.interests.capture(), { ok: true, count: 0, owners: [] });
  assert.equal((await local.interests.restore()).dispatched, 0);
});

// ---------------------------------------------------------------------------------------------
// The extracted PUT /api/settings implementation (`lib/api/settings-write.js`). Moving the handler
// out of api-prompts.js made its collaborators INJECTED, so this case drives it with fake req/res:
// no server, no db, no port. It pins the contract the live save path depends on — the
// `ui_tab_order` broadcast (which captures the local saved-tab owner hints) is AWAITED before the
// response, and a refused capture is a NAMED 202 partial, never a silent 200 — plus the write order
// and the sqlite_busy path the move had to preserve unchanged.
// ---------------------------------------------------------------------------------------------

/** Fake req/res plus the collaborators api-prompts owns; `jsonResponse` is that module's own body. */
function settingsWriteHarness({ body, broadcast } = {}) {
  const calls = { order: [], reports: [] };
  const res = {
    status: null,
    headers: null,
    raw: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(text) { this.raw = String(text); this.body = JSON.parse(String(text)); },
  };
  const deps = {
    db: {
      async setSetting(key, value) { calls.order.push(['setSetting', key, value]); },
      setBackupDir(value, options) { calls.order.push(['setBackupDir', value, options]); },
    },
    readBody: async () => body,
    withSqliteBusyRetry: async (fn) => fn(),
    jsonResponse: (r, status, data) => {
      r.writeHead(status, { 'Content-Type': 'application/json' });
      r.end(JSON.stringify(data));
    },
    broadcastUiPrefs: broadcast || null,
    reportRouteError: (route, error) => { calls.reports.push([route, String((error && error.message) || error)]); },
    classifySqliteError,
    routeError,
  };
  return { req: { headers: { 'x-ctm-client-id': 'originator-1' } }, res, deps, calls };
}

test('the extracted PUT /api/settings handler awaits the UI broadcast before it answers, keeps the named 202 partial, and preserves the write order and the busy/report paths', async () => {
  // (1) A `ui_tab_order` save: the broadcast is AWAITED. The response exists only after the gate is
  // released, and by the time the broadcaster is entered every ordinary write is already persisted.
  const gate = deferred();
  const entered = deferred();
  const broadcasts = [];
  const harness = settingsWriteHarness({
    body: { backup_dir: '/tmp/ctm-backup', ui_tab_order: ['s1'] },
    broadcast: async (keys, originatorId) => {
      broadcasts.push([keys, originatorId]);
      entered.resolve(true);
      await gate.promise;
      return { remoteTabHints: { ok: true, count: 1 } };
    },
  });
  const pending = handlePutSettingsWrite(harness.req, harness.res, harness.deps);
  await entered.promise; // a causal barrier, not a delay: the handler really reached the broadcaster
  assert.equal(harness.res.status, null, 'no response may exist while the tab-hint capture is in flight');
  assert.deepEqual(harness.calls.order, [
    ['setBackupDir', '/tmp/ctm-backup', { persist: false }],
    ['setSetting', 'backup_dir', '/tmp/ctm-backup'],
    ['setSetting', 'ui_tab_order', ['s1']],
  ], 'the backup_dir persist:false call precedes its own setSetting, and both precede the broadcast');
  assert.deepEqual(broadcasts, [[['ui_tab_order'], 'originator-1']],
    'only ui_* keys are broadcast, and the originating client id is excluded');
  gate.resolve(true);
  await pending;
  assert.equal(harness.res.status, 200);
  assert.deepEqual(harness.res.body, { ok: true });

  // (2) A refused capture is a NAMED 202 partial — never a silent 200.
  const refused = settingsWriteHarness({
    body: { ui_tab_order: ['s1'] },
    broadcast: async () => ({ remoteTabHints: { ok: false, code: 'remote_tab_hints_write_failed', partial: true } }),
  });
  await handlePutSettingsWrite(refused.req, refused.res, refused.deps);
  assert.equal(refused.res.status, 202);
  assert.deepEqual(refused.res.body, { ok: true, partial: true, code: 'remote_tab_hints_write_failed' });

  // (3) An ordinary non-ui write answers 200 and never reaches the broadcaster at all.
  const plain = settingsWriteHarness({
    body: { editor_theme: 'dark' },
    broadcast: async () => { throw new Error('the broadcaster must not run for a non-ui key'); },
  });
  await handlePutSettingsWrite(plain.req, plain.res, plain.deps);
  assert.equal(plain.res.status, 200);
  assert.deepEqual(plain.res.body, { ok: true });
  assert.deepEqual(plain.calls.order, [['setSetting', 'editor_theme', 'dark']]);

  // (4) An EMPTY backup_dir keeps the same order and persists '' (never undefined).
  const cleared = settingsWriteHarness({ body: { backup_dir: '' } });
  await handlePutSettingsWrite(cleared.req, cleared.res, cleared.deps);
  assert.deepEqual(cleared.calls.order, [
    ['setBackupDir', '', { persist: false }],
    ['setSetting', 'backup_dir', ''],
  ]);

  // (5) A THROWING broadcast is reported and still answers 200 — a capture failure never fails the save.
  const throwing = settingsWriteHarness({
    body: { ui_active_session: 's9' },
    broadcast: async () => { throw new Error('capture exploded'); },
  });
  await handlePutSettingsWrite(throwing.req, throwing.res, throwing.deps);
  assert.equal(throwing.res.status, 200);
  assert.deepEqual(throwing.calls.reports, [['PUT /api/settings:broadcast', 'capture exploded']]);

  // (6) A sqlite_busy write keeps its 202 { ok:false, busy:true } answer, via the REAL classifier.
  const busy = settingsWriteHarness({ body: { editor_theme: 'dark' } });
  busy.deps.db.setSetting = async () => {
    const error = new Error('database is busy');
    error.code = 'SQLITE_BUSY';
    throw error;
  };
  await handlePutSettingsWrite(busy.req, busy.res, busy.deps);
  assert.equal(busy.res.status, 202);
  assert.equal(busy.res.body.ok, false);
  assert.equal(busy.res.body.busy, true);
});

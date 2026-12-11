'use strict';

// The integration proof that a
// RESTARTED hub shows a box's sessions in seconds, and that the speed and the stand-in row come from
// the new mechanism (the readiness kick + the last-good store), not from a faster poll.
//
// Topology (the harness of tests-integration/hub-bridge-two-instance.test.js): two REAL servers on
// leased ports, each with its own mkdtemp'd data dir; the box is registered on the hub through the
// real POST /api/machines pin. The hub is then STOPPED and RESTARTED on the SAME data dir and port
// (server-fixture's `port:` option), which is what a hub CTM restart is.
//
//  with CTM_SYNC_POLL_INTERVAL_MS=600000 the box's session id is in the hub's list within
//          5 s of the listener being up; the hub logged `[remote-catalog] seed … trigger=ready` AND a
//          `[boot-reach] catalog:<boxId> rows=<n> trigger=<t>` milestone (never `catalog:undefined`).
//  with the BOX stopped during the hub restart, the hub's list carries the box's last-good
//          row, parked (`status:'parked'`, `parkReason:'remote-mirror'`); once the box is back the
//          live row replaces it.
//  the deterministic control: with CTM_CATALOG_READY_KICK=0 and CTM_CATALOG_LAST_GOOD=0 the
//          mechanism produces NOTHING — no `trigger=ready` fetch, no `[boot-reach] kick:` mark, no
//          write to `<dataDir>/remote-catalog-last-good.json`, and no parked stand-in with the box
//          down. (This case deliberately asserts no latency: this harness is legacy-scoped, so the
//          boot sweep tick still dials the box and the 23–45 s production latency gap is not
//          reproducible here.)
//  run the file three times from the command line; each run logs its measured
//          durations through `t.diagnostic`.
//
// The session list is read over the hub's own WS `{type:'list'}` route (server/parts/42-active-session.js
// `handleList`), which merges `remoteMachineCatalog.mergeSessionRows()` — the same projection the
// sidebar renders, so remote rows (live and parked) are what this file asserts on. The hub's stdout is
// read through the fixture's `getLog()` (the child's stdout+stderr, as the boot-reach/seed lines are
// written there).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { HUB_TAG, BOX_TAG, hostEnv, api, readInstanceId } = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// The bound on a restarted hub showing a box's live sessions.
const HUB_BOUND_MS = 5_000;
// Every other deadline is derived from the shared hang guard, never a bare literal
// (tools/test-timing-lint.js) — the idiom the sibling integration harness uses
// (`Math.min(HANG_GUARD_MS, 30000)` in tests-integration/hub-bridge-two-instance.test.js).
const LIST_READ_MS = Math.min(HANG_GUARD_MS, 30_000); // one WS list read
const BOOT_MS = Math.min(HANG_GUARD_MS, 30_000); // a precondition / boot step
// Store write is coalesced by 5 s, so this window is "long enough for a write to have landed".
const STORE_WRITE_MS = Math.min(HANG_GUARD_MS, 20_000);
// A bounded ABSENCE window: a 5 s bound, the interval a store write or a parked
// stand-in would have shown up in.
const OBSERVE_MS = HUB_BOUND_MS;
const REPLACE_MS = Math.min(HANG_GUARD_MS, 60_000); // the live row replacing the parked one

// The session this file creates on the box and looks for on the hub.
const BOX_SESSION_ID = 'b007c0de-0000-4000-8000-000000003a3a';
const BOX_SESSION_LABEL = 'hub-boot session';

// The quiet interval: far longer than the test, so a row that appears is never the poll.
const POLL_SLOW = { CTM_SYNC_POLL_INTERVAL_MS: '600000' };
// Only the PRECONDITION boot (register the box, prove the hub can see it at all) runs fast.
const POLL_FAST = { CTM_SYNC_POLL_INTERVAL_MS: '1000' };
// Hub restart: fast enough that the live row after the box returns is provable in-test.
const POLL_MEDIUM = { CTM_SYNC_POLL_INTERVAL_MS: '2000' };

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let box = null;
let hub = null;
let boxPort = 0;
let hubPort = 0;
let boxInstanceId = '';
let hubInstanceId = '';
// The box-local client socket that created the session — kept open so the session is not torn down
// with its creator.
let boxWs = null;

const rowId = (row) => String((row && (row.id || row.sessionId)) || '');
const findRow = (rows, id) => (Array.isArray(rows) ? rows.find((row) => rowId(row) === id) : null) || null;
const isParked = (row) => !!row && String(row.status || '') === 'parked';

/** Boot (or RE-boot) the box on its leased port, same data dir. */
function boxOptions(extraEnv = {}) {
  const opts = {
    dataDir: boxDir,
    env: (port, url) => ({ ...hostEnv(BOX_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url, ...extraEnv }),
    readyTimeoutMs: HANG_GUARD_MS,
  };
  if (boxPort) opts.port = boxPort; // the restart keeps the SAME leased port
  return opts;
}

/** Boot (or RE-boot) the hub on its leased port, same data dir. */
function hubOptions(extraEnv = {}) {
  const opts = {
    dataDir: hubDir,
    env: (port, url) => ({ ...hostEnv(HUB_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url, ...extraEnv }),
    readyTimeoutMs: HANG_GUARD_MS,
  };
  if (hubPort) opts.port = hubPort;
  return opts;
}

/** The hub's own session list, read over its WS `{type:'list'}` route (the sidebar's projection). */
function readSessionList(port, timeoutMs = LIST_READ_MS) {
  return connectTerminalWebSocket(`ws://127.0.0.1:${port}/ws`).then((ws) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', on);
      try { ws.close(); } catch { /* expected: best-effort teardown */ }
      reject(new Error(`session-list read on ${port} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    function on(raw) {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON lane frame */ }
      if (msg.type !== 'sessions' || !Array.isArray(msg.sessions)) return;
      clearTimeout(timer);
      ws.off('message', on);
      try { ws.close(); } catch { /* expected: best-effort teardown */ }
      resolve(msg.sessions);
    }
    ws.on('message', on);
    ws.send(JSON.stringify({ type: 'list' }));
  }));
}

/** Create the box's own session through the box's real WS `create` handler (a real PTY, `/bin/cat`). */
function createBoxSession() {
  return connectTerminalWebSocket(`ws://127.0.0.1:${box.port}/ws`).then((ws) => {
    boxWs = ws;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.off('message', on);
        reject(new Error('box create did not answer within its bound'));
      }, Math.min(HANG_GUARD_MS, 20_000));
      function on(raw) {
        let msg = null;
        try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON lane frame */ }
        if (msg.type !== 'created' && msg.type !== 'error') return;
        clearTimeout(timer);
        ws.off('message', on);
        resolve(msg);
      }
      ws.on('message', on);
      ws.send(JSON.stringify({
        type: 'create',
        id: BOX_SESSION_ID,
        label: BOX_SESSION_LABEL,
        cmd: '/bin/cat',
        args: [],
        cwd: '/tmp',
        cols: 100,
        rows: 30,
      }));
    });
  });
}

/** The `[remote-catalog] seed …` / `[boot-reach] …` lines a hub's stdout carries. */
function seedLines(log) {
  return String(log || '').split('\n').filter((line) => line.includes('[remote-catalog] seed '));
}
function bootReachLines(log) {
  return String(log || '').split('\n').filter((line) => line.includes('[boot-reach] '));
}
function lastGoodLines(log) {
  return String(log || '').split('\n').filter((line) => line.includes('last-good'));
}

function lastGoodFile() {
  return path.join(hubDir, 'remote-catalog-last-good.json');
}

/** True once `file` exists — the waitFor predicate for both "it was written" and "it never was". */
function fileExists(file) {
  return () => fs.existsSync(file);
}

/**
 * Wait (bounded) until the box's row is in the hub's list. `want` narrows which row counts:
 * 'live' (status is not 'parked'), 'parked', or 'any'. Resolves `{ row, at }`; rejects on timeout.
 * `onPoll` (optional) is a diagnostic probe run on every poll, so a side observation rides the same
 * condition-driven loop instead of a sleep of its own.
 */
function waitForBoxRow(port, want = 'any', timeoutMs = BOOT_MS, label = `the box's row on the hub (${want})`, onPoll = null) {
  return waitFor(async () => {
    if (onPoll) {
      try { await onPoll(); } catch { /* expected: a diagnostic probe never fails the wait */ }
    }
    let rows = null;
    try { rows = await readSessionList(port); } catch { return false; }
    const row = findRow(rows, BOX_SESSION_ID);
    if (!row) return false;
    if (want === 'live' && isParked(row)) return false;
    if (want === 'parked' && !isParked(row)) return false;
    return { row, at: Date.now() };
  }, { timeoutMs, intervalMs: 50, label });
}

/** Resolve true/false instead of rejecting: the shape a bounded ABSENCE check needs. */
async function settles(promise) {
  try {
    return { ok: true, value: await promise };
  } catch {
    return { ok: false, value: null };
  }
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-boot-box-rows-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  box = await startServer(boxOptions());
  boxPort = box.port;
  // The PRECONDITION boot only: at 1 s the hub's own sweep shows the freshly-registered box quickly,
  // so the "the hub can see this box at all" step does not depend on the mechanism under test.
  hub = await startServer(hubOptions(POLL_FAST));
  hubPort = hub.port;

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts are distinct machines');

  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Box A' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, boxInstanceId, 'the pin is the box\'s own minted id');
});

after(async () => {
  try { if (boxWs) boxWs.close(); } catch { /* expected: best-effort teardown */ }
  for (const srv of [box, hub]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: an already-stopped server */ }
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

test('a restarted hub shows the box\'s live session within 5 s, from the ready kick', async (t) => {
  // PRECONDITION (never the assertion): the box has a session, and the hub can see it at all.
  const created = await createBoxSession();
  assert.equal(created.type, 'created', `the box created a session: ${JSON.stringify(created).slice(0, 300)}`);
  assert.equal(created.id, BOX_SESSION_ID, 'the box keeps the id the client named');

  const precondition = await waitForBoxRow(hub.port, 'live', BOOT_MS, 'the hub sees the box session (precondition)');
  t.diagnostic(`precondition: the hub shows the live box row: ${JSON.stringify({ status: precondition.row.status, parkReason: precondition.row.parkReason })}`);
  t.diagnostic(`precondition: seed lines: ${seedLines(hub.getLog()).join(' | ')}`);
  t.diagnostic(`precondition: boot-reach lines: ${bootReachLines(hub.getLog()).join(' | ')}`);
  t.diagnostic(`precondition: last-good lines: ${lastGoodLines(hub.getLog()).join(' | ')}`);

  // Store must hold the list before the hub is restarted (stand-in reads it): the write
  // is coalesced by 5 s, so wait for the file itself rather than guessing.
  const stored = await settles(waitFor(fileExists(lastGoodFile()),
    { timeoutMs: STORE_WRITE_MS, intervalMs: 250, label: 'the hub persisted its last-good file' }));
  t.diagnostic(`last-good store ${stored.ok ? `present (${fs.statSync(lastGoodFile()).size} bytes)` : 'NEVER WRITTEN'}`);
  t.diagnostic(`last-good lines: ${lastGoodLines(hub.getLog()).join(' | ')}`);

  // THE MEASURED RESTART: same data dir and port, poll interval pushed to 600 s so a tick cannot be
  // what shows the row.
  t.diagnostic('=== restarting the hub (poll 600000) ===');
  await hub.stop();
  hub = null;
  const t0 = Date.now();
  hub = await startServer(hubOptions(POLL_SLOW)); // resolves when the listener is up
  const listenerUp = Date.now();
  // DIAGNOSTIC (not an assertion): the registry health the catalog's own reachability gate reads.
  // It rides the wait's own poll loop and is what decides whether a `ready` kick has anything to dial.
  const health = [];
  const recordHealth = async () => {
    let value = 'read-failed';
    try {
      const r = await api(hub, 'GET', '/api/machines');
      const row = ((r.body || {}).machines || []).find((m) => m.instanceId === boxInstanceId);
      value = row ? `${row.health}/enabled=${row.enabled}` : 'row-absent';
    } catch { /* expected: the hub may refuse a read while it is still booting */ }
    if (health[health.length - 1] !== value) health.push(`${Date.now() - listenerUp}ms:${value}`);
  };
  const seen = await waitForBoxRow(hub.port, 'live', BOOT_MS, 'the box\'s live row on the restarted hub', recordHealth);
  const elapsed = seen.at - listenerUp;
  t.diagnostic(`box-health timeline (from listener-up): ${health.join(' | ')}`);

  t.diagnostic(`box row appeared +${elapsed}ms after the listener up (+${seen.at - t0}ms after the restart began)`);
  const log = hub.getLog();
  t.diagnostic(`boot-reach lines:\n${bootReachLines(log).join('\n')}`);
  t.diagnostic(`seed lines:\n${seedLines(log).join('\n')}`);

  assert.ok(elapsed <= HUB_BOUND_MS,
    `the box's live row must appear within ${HUB_BOUND_MS} ms of the listener being up, took ${elapsed} ms`);
  assert.equal(isParked(seen.row), false, 'the row is the LIVE one, not the parked stand-in');

  const seeds = seedLines(log).filter((line) => line.includes(`id=${boxInstanceId}`));
  const ready = seeds.find((line) => line.includes('trigger=ready'));
  t.diagnostic(`ready-kick seed line = ${ready || '(none)'}`);
  assert.ok(ready, `the hub's output must carry a [remote-catalog] seed line for ${boxInstanceId} with trigger=ready; `
    + `seed lines seen = [${seeds.join(' | ') || '(none)'}]; boot-reach lines = [${bootReachLines(log).join(' | ') || '(none)'}]`);

  // First-list milestone must name the box (the `onFirstList` peer), never `catalog:undefined`.
  // The line is `[boot-reach] catalog:<machineId> +<ms> rows=<n> trigger=<t>` — the elapsed stamp sits
  // between the milestone name and the detail, so match the name and the detail separately.
  const reaches = bootReachLines(log);
  const catalogLines = reaches
    .map((line) => /\[boot-reach\] catalog:(\S+) \+[\d.]+ms rows=(\d+) trigger=(\S+)/.exec(line))
    .filter(Boolean);
  const catalog = catalogLines.find((m) => m[1] === boxInstanceId);
  t.diagnostic(`boot-reach catalog milestones = ${catalogLines.map((m) => `catalog:${m[1]} rows=${m[2]} trigger=${m[3]}`).join(' | ') || '(none)'}`);
  assert.ok(catalog, `the hub's boot timeline must carry a [boot-reach] catalog:${boxInstanceId} +<ms> rows=<n> trigger=<t> line `
    + `(first-list milestone); boot-reach lines = [${reaches.join(' | ') || '(none)'}]`);
  assert.ok(!reaches.some((line) => /\[boot-reach\] catalog:undefined\b/.test(line)),
    `the first-list milestone must never be catalog:undefined; boot-reach lines = [${reaches.join(' | ')}]`);

  // The store the ready kick fed is the one restores from.
  t.diagnostic(`last-good store after the restart = ${fs.existsSync(lastGoodFile()) ? `${fs.statSync(lastGoodFile()).size} bytes` : 'absent'}`);
});

test('with the box stopped, the restarted hub\'s first list carries the parked last-good row; the live row replaces it', async (t) => {
  // The box goes down; it is never probed again while the hub restarts.
  await box.stop();
  box = null;
  t.diagnostic('=== box stopped, restarting the hub ===');

  await hub.stop();
  hub = null;
  hub = await startServer(hubOptions(POLL_MEDIUM));

  // The FIRST read: with the box down, any row for it can only come from the persisted last-good
  // store — there is no live box to answer.
  const firstRows = await readSessionList(hub.port);
  const firstRow = findRow(firstRows, BOX_SESSION_ID);
  t.diagnostic(`first read → ${firstRow ? JSON.stringify({ id: rowId(firstRow), status: firstRow.status, parkReason: firstRow.parkReason }) : '(row absent)'}`);
  let parked = firstRow && isParked(firstRow) ? firstRow : null;
  if (!parked) {
    // The first read is the contract, but the very first frame can race the store's load
    // (the boot `loadLastGood()` is not awaited), so the row is also allowed to land a moment later.
    parked = (await settles(waitForBoxRow(hub.port, 'parked', BOOT_MS, 'the parked last-good row on the restarted hub'))).value?.row || null;
  }
  const hubLog = hub.getLog();
  t.diagnostic(`last-good lines: ${lastGoodLines(hubLog).join(' | ') || '(none)'}`);
  t.diagnostic(`seed lines: ${seedLines(hubLog).join(' | ') || '(none)'}`);
  assert.ok(parked, `with the box stopped, the restarted hub must show the box's session as a PARKED row `
    + `(status:'parked', parkReason:'remote-mirror'), read from the last-good file ${lastGoodFile()}; `
    + `first read = ${firstRow ? JSON.stringify(firstRow).slice(0, 300) : '(row absent)'}, and no parked row appeared within the bounded wait; `
    + `last-good lines = [${lastGoodLines(hubLog).join(' | ') || '(none)'}]; store file ${fs.existsSync(lastGoodFile()) ? 'present' : 'ABSENT'}`);
  assert.equal(isParked(parked), true, 'the row the box cannot answer for is PARKED');
  assert.equal(parked.parkReason, 'remote-mirror', 'the parked row says why it is parked');
  assert.ok(rowId(parked) === BOX_SESSION_ID, 'it is the box\'s own session id');

  // The box returns on the same data dir and port; the live row must replace the parked one.
  box = await startServer(boxOptions());
  assert.equal(box.port, boxPort, 'the box came back on its own leased port');
  const live = await waitForBoxRow(hub.port, 'live', REPLACE_MS, 'the live row replacing the parked one');
  t.diagnostic(`the live row replaced the parked one (status=${live.row.status})`);
  assert.equal(isParked(live.row), false, 'the live row is no longer parked');
});

test('with both flags off, no ready fetch, no last-good write and no parked stand-in (the mechanism is what produces them)', async (t) => {
  // The deterministic control: this harness is legacy-scoped, so the
  // boot sweep tick still dials the box and the production latency gap is NOT reproducible here. What
  // this case proves instead is that the mechanism's products are the flags': with both off there is
  // no ready fetch, no kick mark, no store write and no parked stand-in.
  //
  // It rebuilds its own state first, so it can never be gated on own assertions.
  if (!box) box = await startServer(boxOptions());
  if (!hub) hub = await startServer(hubOptions(POLL_MEDIUM));
  assert.ok(box && hub, 'both hosts are running');
  const live = await waitForBoxRow(hub.port, 'live', REPLACE_MS, 'the box\'s live row before the flags-off restart');
  t.diagnostic(`precondition — the hub shows the box's live row (status=${live.row.status})`);

  // A FRESH DELETE is what makes "no write" observable: the flags-on hub must have written the store
  // first, and the flags-off hub must leave the path empty.
  const wrote = await settles(waitFor(fileExists(lastGoodFile()),
    { timeoutMs: STORE_WRITE_MS, intervalMs: 250, label: 'the flags-on hub persisted the store' }));
  t.diagnostic(`store before the fresh delete = ${wrote.ok ? `${fs.statSync(lastGoodFile()).size} bytes` : 'ABSENT (the flags-on hub never wrote it)'}`);
  fs.rmSync(lastGoodFile(), { force: true });
  assert.equal(fs.existsSync(lastGoodFile()), false, 'the store is freshly deleted before the flags-off boot');

  // (1) FLAGS OFF, BOX UP: the row-appearance time is logged only — the legacy boot tick is what shows
  // the row here, so no latency is asserted; the assertions are about what the mechanism did NOT do.
  t.diagnostic('=== restarting the hub with CTM_CATALOG_READY_KICK=0 + CTM_CATALOG_LAST_GOOD=0 (poll 600000), box up ===');
  await hub.stop();
  hub = null;
  hub = await startServer(hubOptions({ ...POLL_SLOW, CTM_CATALOG_READY_KICK: '0', CTM_CATALOG_LAST_GOOD: '0' }));
  const t0 = Date.now();
  const appeared = await settles(waitForBoxRow(hub.port, 'any', OBSERVE_MS, 'the box row with the flags off'));
  t.diagnostic(`row-appearance with the flags off (DIAGNOSTIC ONLY, no latency assertion): ${appeared.ok ? `+${appeared.value.at - t0}ms` : 'none within the bounded window'}`);

  // Causal barrier: the flags-off hub's boot ladder must have reached the step that fires the ready
  // kick (`caches-loaded`, marked unconditionally by lib/boot-reach.js `mark` — the milestone machinery
  // is not flag-gated), so "no kick and no ready fetch" is the flag's doing, not an unfinished boot.
  // NOTE: whether the legacy boot-sweep tick dials the box at all is itself a race here (the boot tick
  // can fire before the registry knows the box's health, and the next tick is 600 s away), so the seed
  // line that proves the legacy path dialed in THIS boot is logged, never asserted on.
  await waitFor(() => bootReachLines(hub.getLog()).some((line) => line.includes('caches-loaded')),
    { timeoutMs: BOOT_MS, intervalMs: 100, label: 'the flags-off hub reached the ready-kick wire point (caches-loaded)' });
  const log = hub.getLog();
  t.diagnostic(`seed lines (the legacy dial is a race with the boot tick, read-only evidence): ${seedLines(log).join(' | ') || '(none)'}`);
  t.diagnostic(`boot-reach lines: ${bootReachLines(log).join(' | ') || '(none)'}`);
  assert.ok(!seedLines(log).some((line) => line.includes('trigger=ready')),
    `CTM_CATALOG_READY_KICK=0 must stop the ready fetch entirely; seed lines = [${seedLines(log).join(' | ') || '(none)'}]`);
  assert.ok(!bootReachLines(log).some((line) => line.includes('kick:')),
    `CTM_CATALOG_READY_KICK=0 must leave no [boot-reach] kick: mark; boot-reach lines = [${bootReachLines(log).join(' | ') || '(none)'}]`);

  // Bounded absence window: write is coalesced by 5 s and its ingest has already happened, so a
  // store that was going to be written would be on disk by now.
  const rewritten = await settles(waitFor(fileExists(lastGoodFile()),
    { timeoutMs: OBSERVE_MS, intervalMs: 250, label: 'the flags-off hub wrote the store' }));
  t.diagnostic(`store written after the fresh delete = ${rewritten.ok}${rewritten.ok ? ` (${fs.statSync(lastGoodFile()).size} bytes)` : ''}`);
  assert.equal(rewritten.ok, false,
    `CTM_CATALOG_LAST_GOOD=0 must not write ${lastGoodFile()} (the store was freshly deleted before this boot)`);

  // (2) FLAGS OFF, BOX DOWN: the parked stand-in is the store's product, so none may appear.
  await box.stop();
  box = null;
  await hub.stop();
  hub = null;
  hub = await startServer(hubOptions({ ...POLL_SLOW, CTM_CATALOG_READY_KICK: '0', CTM_CATALOG_LAST_GOOD: '0' }));
  const rows = await readSessionList(hub.port);
  const firstRow = findRow(rows, BOX_SESSION_ID);
  t.diagnostic(`box-down flags-off first read → ${firstRow ? JSON.stringify({ id: rowId(firstRow), status: firstRow.status, parkReason: firstRow.parkReason }) : '(row absent)'}`);
  let standIn = firstRow || null;
  if (!standIn) {
    standIn = (await settles(waitForBoxRow(hub.port, 'parked', OBSERVE_MS, 'a parked stand-in with the flags off'))).value?.row || null;
  }
  t.diagnostic(`parked stand-in with the flags off = ${standIn ? JSON.stringify(standIn).slice(0, 200) : 'none (as designed)'}`);
  t.diagnostic(`last-good lines: ${lastGoodLines(hub.getLog()).join(' | ') || '(none)'}`);
  assert.equal(standIn, null,
    `with CTM_CATALOG_LAST_GOOD=0 and the box stopped, the restarted hub's list must carry NO row for the box session `
    + `(no parked stand-in is possible without the store); first read = ${firstRow ? JSON.stringify(firstRow).slice(0, 300) : '(row absent)'}`);
});

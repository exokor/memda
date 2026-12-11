'use strict';

// The hub's box catalog stays correct from the box's own
// session-list STREAM alone, with zero periodic `list` requests.
//
// ---------------------------------------------------------------------------------------------
// WHAT IS REAL
//   * The BOX is a real CTM `server.js` child process (tests/helpers/server-fixture `startServer`,
//     leased port, its own mkdtemp'd data dir). Everything on it is the shipped code: the WS router
//     (`create`/`rename`/`kill`), `POST /api/sessions/:id/attention-dismiss`, the session-list
//     PRODUCER (server/parts/46-heartbeat-token.js -> lib/broadcast-serialize.js +
//     lib/broadcast-payload-memo.js), and the diagnostics counter read back over HTTP
//     (`/api/diagnostics/event-loop` -> `wsOutbound.sessionsFull['list-reply']['peer-control']`).
//   * The HUB SIDE MECHANISM is the shipped code, running in this test process: the real
//     lib/remote-machine-link.js (dial, peer-control handshake, the `sessions`/`sessions-delta`
//     frame lane), the real lib/remote-machine-catalog.js (`fetchCatalog` / `refreshAll` /
//     `refreshIfStale` / `recordSessionList` / `catalogFor`) and the real
//     lib/remote-machine-catalog-watch.js (`reconcileWatches` / `refreshIfStale` / `counters`).
//     The delta CONSUMER is the real lib/session-list-delta.js `resolveLinkFrame` -> the shared UMD
//     core public/js/core/session-list-delta-client.js. Nothing in the delta path is faked.
//
// WHAT IS STUBBED (the hub is NOT a booted CTM server -- only its catalog pipeline is under test)
//   * the hub's machine REGISTRY: one injected row (enabled, health 'reachable', url = the box);
//   * the hub's ingest-fence IDENTITY peers (`localSession` / `localInstanceId` / `ownerLineage` /
//     `ledgerOwner` / `localMirror`), stubbed to "this row is not mine" -- the true answer for a
//  box-owned row, so no real row is fenced out;
//   * the hub's `onChange` re-broadcast sink (this harness has no hub browser list to refresh).
//   * There is no hub HTTP server here: the assertion surface on the hub side is the modules' own
//     return values (`catalog.catalogFor`, `catalogWatch.counters()`), not an endpoint.
//
// The "zero list frames" assertion is the box's OWN counter, not a hub-side guess: the
// `peer-control` bucket of `sessionsFull['list-reply']` counts exactly the `sessions` frames the box
// sent in reply to a `{type:'list'}` from the hub's control link. A causal proof step (one direct
// `link.requestSessionList`) runs after the sweeps to show the counter is live.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const {
  BOX_TAG, HUB_TAG, api, awaitFrame, hostEnv, readInstanceId,
} = require('../tests/helpers/remote-pair');

const link = require('../lib/remote-machine-link');
const catalog = require('../lib/remote-machine-catalog');
const catalogWatch = require('../lib/remote-machine-catalog-watch');
const { canonicalRowForHash, rowIdKey } = require('../lib/session-list-delta');

// 135_000 for tests-integration/ (tools/wait-for.js). Every wait below is a slice of it, so a stuck
// wait fails by NAME well before the runner's anonymous file ceiling.
const HANG_GUARD_MS = hangGuardMsFor(__filename);
const SEED_TIMEOUT_MS = 30_000;
const WAIT_TIMEOUT_MS = 20_000;
const RUN_DEADLINE_MS = 90_000;

// Fixed seed. Printed in every parity failure so the walk is reproducible.
const SEED = 0x5eed0c47;
const WALK_STEPS = 200;
const CHECKPOINT_EVERY = 40;
const MAX_LIVE = 3;

const HUB_INSTANCE_ID = 'hub-catalog-parity-0000-4000-8000-000000000001';

// Fields the row builder recomputes from the wall clock on EVERY build,
// with no broadcast behind the change. They are the "age" projections the canonical hash's
// STAMP_PATHS/AGE_PATHS do not cover, so a hub row reconstructed from an earlier frame and a
// freshly built box row legitimately differ in exactly these and nowhere else. Kept deliberately
// SHORT and explicit: anything outside this list that differs is a real divergence and fails.
const VOLATILE_FIELDS = Object.freeze([
  'stalledQuietMs', // the stalled-evidence age (only set while a ledger verdict says 'stalled')
  'idleMin', // whole minutes since the last input, recomputed per build
]);

const SILENT_LOG = { warn() {}, error() {}, log() {} };

// ---------------------------------------------------------------------------------------------
// Process environment (never at module top level -- set in before(), restored in after())
// ---------------------------------------------------------------------------------------------

const _savedEnv = new Map();
let _envDirty = false;

function _setEnvFrom(source) {
  for (const [key, value] of Object.entries(source)) {
    if (!_savedEnv.has(key)) _savedEnv.set(key, process.env[key]);
    process.env[key] = value;
  }
  _envDirty = true;
}

function _restoreEnv() {
  if (!_envDirty) return;
  for (const [key, value] of _savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  _savedEnv.clear();
  _envDirty = false;
}

// ---------------------------------------------------------------------------------------------
// Fixture state
// ---------------------------------------------------------------------------------------------

let box = null;
let tmpRoot = '';
let boxInstanceId = '';
let boxWsUrl = '';
/** The box's browser socket: drives mutations AND is the "fresh full list" reader. */
let boxBrowser = null;
/**
 * A second box socket that never sends anything: it only RECORDS the full `sessions` frames the box
 * broadcasts. Used purely as a second oracle in failure diagnostics, to separate "the hub's
 * row is stale" from "a solicited list reply is a deeper projection than any broadcast".
 */
let boxRecorder = null;
let _lastBroadcastRows = [];

function _boxRow() {
  return {
    instanceId: boxInstanceId,
    displayName: 'Catalog Parity Box',
    url: box.url,
    enabled: true,
    health: 'reachable',
  };
}

/** The hub's control link, or null. */
function _boxLink() {
  return link.linkFor(boxInstanceId);
}

// ---------------------------------------------------------------------------------------------
// The hub-side wiring: real modules, injected registry/identity/hub-broadcast seams only.
// ---------------------------------------------------------------------------------------------

function _wireHub() {
  const registry = {
    listMachines: () => ({ machines: [_boxRow()] }),
    // A constant revision keeps `machineRows`' 2 s snapshot cache from ever re-reading: this
    // registry never changes for the life of the file.
    registryRevision: () => 1,
  };
  catalog.configure({
    registry,
    link,
    env: process.env,
    // The ingest fence's clauses 2-4. Every answer below is the honest one for a
    // box-owned row: this hub does not own the id, does not lineage-link to its owner, and its
    // durable ledger has no row for it. Without them the fence counts `faults` (a degraded state),
    // which is noise this test must not manufacture.
    localSession: () => false,
    localInstanceId: () => HUB_INSTANCE_ID,
    ownerLineage: () => false,
    ledgerOwner: () => null,
    localMirror: () => null,
    onChange: () => {},
    log: SILENT_LOG,
  });
  link.configure({
    env: process.env,
    machineRow: (id) => (String(id) === boxInstanceId ? _boxRow() : null),
    notePlannedRestart: () => {},
    log: SILENT_LOG,
  });
}

// ---------------------------------------------------------------------------------------------
// The box's own counter: the honest "how many list replies did the hub's control link solicit?"
// ---------------------------------------------------------------------------------------------

async function boxListReplyCount() {
  const res = await api(box, 'GET', '/api/diagnostics/event-loop');
  assert.equal(res.status, 200, `GET /api/diagnostics/event-loop on the box: ${res.status} ${res.text.slice(0, 300)}`);
  const counter = res.body
    && res.body.wsOutbound
    && res.body.wsOutbound.sessionsFull
    && res.body.wsOutbound.sessionsFull['list-reply']
    && res.body.wsOutbound.sessionsFull['list-reply']['peer-control'];
  assert.ok(counter && typeof counter.messages === 'number',
    `the box must report wsOutbound.sessionsFull['list-reply']['peer-control']: ${res.text.slice(0, 400)}`);
  return counter.messages;
}

// ---------------------------------------------------------------------------------------------
// Hub catalog reads and row comparison
// ---------------------------------------------------------------------------------------------

function hubRowsById() {
  const entry = catalog.catalogFor(boxInstanceId);
  const out = new Map();
  for (const row of (entry && entry.rows) || []) out.set(rowIdKey(row.id), row);
  return out;
}

/** The row as the parity comparison sees it: VOLATILE_FIELDS dropped, then the canonical form. */
function canonicalRow(row) {
  const bare = { ...row };
  for (const field of VOLATILE_FIELDS) delete bare[field];
  return canonicalRowForHash(bare);
}

/** A leaf rendered for a failure message: short, quoted, and never a whole ~20 KB row. */
function _leaf(value) {
  const text = JSON.stringify(value === undefined ? null : value);
  const shown = text === undefined ? String(value) : text;
  return shown.length > 140 ? `${shown.slice(0, 140)}…` : shown;
}

/** Dotted paths where two rows differ (paths only -- never whole rows, they are ~20 KB each). */
function diffPaths(a, b, prefix = '') {
  const out = [];
  if (a === b) return out;
  const aObj = a !== null && typeof a === 'object';
  const bObj = b !== null && typeof b === 'object';
  const bothArrays = Array.isArray(a) && Array.isArray(b);
  if (!aObj || !bObj || (Array.isArray(a) !== Array.isArray(b))) {
    out.push(`${prefix || '(row)'} ${_leaf(a)} != ${_leaf(b)}`);
    return out;
  }
  if (Array.isArray(a) && !bothArrays) {
    out.push(`${prefix || '(row)'} ${_leaf(a)} != ${_leaf(b)}`);
    return out;
  }
  if (Array.isArray(a)) {
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${prefix || '(row)'} ${_leaf(a)} != ${_leaf(b)}`);
    return out;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of [...keys].sort()) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (!Object.prototype.hasOwnProperty.call(a, key) || !Object.prototype.hasOwnProperty.call(b, key)) {
      out.push(`${next} (present on ${Object.prototype.hasOwnProperty.call(a, key) ? 'hub' : 'box'} only)`);
      continue;
    }
    out.push(...diffPaths(a[key], b[key], next));
  }
  return out;
}

/** Compare the hub's stream-maintained rows to a fresh box list. Returns human-readable problems. */
function compareRows(hub, freshRows) {
  const fresh = new Map();
  for (const row of Array.isArray(freshRows) ? freshRows : []) fresh.set(rowIdKey(row.id), row);
  const problems = [];
  for (const id of fresh.keys()) if (!hub.has(id)) problems.push(`hub catalog is MISSING ${id} (the box's fresh list has it)`);
  for (const id of hub.keys()) if (!fresh.has(id)) problems.push(`hub catalog still holds ${id} (the box's fresh list does not)`);
  for (const [id, row] of hub) {
    const other = fresh.get(id);
    if (!other) continue;
    for (const fieldPath of diffPaths(canonicalRow(row), canonicalRow(other))) {
      problems.push(`row ${id}: .${fieldPath} differs between the hub catalog and the box's fresh list`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Box-side seams
// ---------------------------------------------------------------------------------------------

/**
 * One node's own list, taken WITHOUT the catalog: a plain browser socket (no `sessions-delta`
 * capability, so the box always sends it FULL frames) is asked `{type:'list'}`. Because it is a
 * plain browser, every `sessions` frame it ever sees is a complete row set either way, so whichever
 * arrives first is an honest sample of the box's truth and never feeds the hub's catalog.
 */
function freshBoxList(timeoutMs = WAIT_TIMEOUT_MS) {
  const reply = awaitFrame(boxBrowser, (m) => m.type === 'sessions', timeoutMs,
    "the box's sessions reply to {type:'list'} on the test reader socket");
  boxBrowser.send(JSON.stringify({ type: 'list' }));
  return reply.then((frame) => frame.sessions || []);
}

let _createSeq = 0;

async function createBoxSession(label) {
  _createSeq += 1;
  const id = `catalog-parity-${String(_createSeq).padStart(4, '0')}-0000-4000-8000-000000000000`.slice(0, 36);
  const reply = awaitFrame(boxBrowser,
    (m) => (m.type === 'created' && m.id === id) || m.type === 'error',
    WAIT_TIMEOUT_MS, `the box to create ${id}`);
  boxBrowser.send(JSON.stringify({
    type: 'create', id, label, cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 80, rows: 24,
  }));
  const frame = await reply;
  assert.equal(frame.type, 'created', `box create ${id}: ${JSON.stringify(frame).slice(0, 300)}`);
  return id;
}

async function renameBoxSession(id, title) {
  const reply = awaitFrame(boxBrowser, (m) => m.type === 'renamed' && m.id === id, WAIT_TIMEOUT_MS,
    `the box to rename ${id}`);
  boxBrowser.send(JSON.stringify({ type: 'rename', id, title }));
  await reply;
}

async function killBoxSession(id) {
  boxBrowser.send(JSON.stringify({ type: 'kill', id }));
  // The box drops the row from `_listableSessions` on the same tick (`_userCloseAccepted`), so
  // convergence here is a condition wait over the box's own list, never a sleep.
  await waitFor(async () => !(await freshBoxList()).some((row) => rowIdKey(row.id) === rowIdKey(id)),
    { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: 150, label: `the box to stop listing ${id}` });
}

async function dismissBoxAttention(id, dismissed) {
  const res = await api(box, 'POST', `/api/sessions/${encodeURIComponent(id)}/attention-dismiss`, { dismissed });
  assert.equal(res.status, 200, `POST attention-dismiss ${id}: ${res.status} ${res.text.slice(0, 300)}`);
}

// ---------------------------------------------------------------------------------------------
// Seeded walk
// ---------------------------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickMutation(rand, liveCount) {
  if (liveCount === 0) return 'create';
  if (liveCount < MAX_LIVE && rand() < 0.3) return 'create';
  const r = rand();
  if (r < 0.4) return 'rename';
  if (r < 0.75) return 'attention';
  return 'kill';
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

before(async () => {
  // The hub-side module env: `CTM_SYNC_PEER_TOKENS` + the tag the dial signs with. hostEnv() is the
  // shared fixture's own map, so the hub and the box cannot drift about the credential. The
  // box child spreads the same map with its own tag (its caller env wins over the inherited one).
  _setEnvFrom(hostEnv(HUB_TAG));

  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-catalog-parity-'));
  const boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(boxDir, { recursive: true });
  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  boxInstanceId = await readInstanceId(box);
  boxWsUrl = `${box.url.replace(/^http/, 'ws')}`;

  link._resetForTests();
  catalog._resetForTests();
  catalogWatch._resetForTests();
  _wireHub();

  boxBrowser = await connectTerminalWebSocket(boxWsUrl);
  boxRecorder = await connectTerminalWebSocket(boxWsUrl);
  boxRecorder.on('message', (raw) => {
    let msg = null;
    try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON frame on this lane */ }
    if (msg && msg.type === 'sessions' && Array.isArray(msg.sessions)) _lastBroadcastRows = msg.sessions;
  });
});

after(async () => {
  try { boxBrowser?.close(); } catch { /* expected: best-effort teardown */ }
  try { boxRecorder?.close(); } catch { /* expected: best-effort teardown */ }
  const open = _boxLink();
  if (open) {
    try { link.closeLink(open); } catch { /* expected: best-effort teardown */ }
  }
  link._resetForTests();
  catalog._resetForTests();
  catalogWatch._resetForTests();
  try { await box?.stop(); } catch { /* expected: best-effort teardown */ }
  if (tmpRoot) {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort teardown */ }
  }
  _restoreEnv();
});

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('after the seed, 3 sweep ticks send zero list frames, and a box rename reaches the hub catalog', async () => {
  // A fresh box has an empty list, and an empty catalog entry passes trivially. Two live sessions
  // give the seed, the sweeps and the rename step a real row to be wrong about.
  const seedIds = [await createBoxSession('catalog parity seed one'), await createBoxSession('catalog parity seed two')];

  // Seed the box's session list with a forced fetch (the explicit-fresh caller keeps calling
  // fetchCatalog directly). This also opens the control link and completes the peer handshake.
  const seeded = await waitFor(async () => {
    const res = await catalog.fetchCatalog(_boxRow(), {}, { trigger: 'linkReady' });
    return res && res.ok && res.rowCount >= seedIds.length ? res : null;
  }, { timeoutMs: SEED_TIMEOUT_MS, intervalMs: 500, label: 'the hub to seed the box catalog over its control link' });
  assert.ok(seeded.rowCount >= seedIds.length, `the seeded catalog must hold the box's own sessions: ${JSON.stringify(seeded)}`);

  await waitFor(() => link.isSessionStreamCurrent(_boxLink()) === true,
    { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: 100, label: "the box's session stream to be current on the hub link" });

  // Quiet window: the link's `onLinkReady` seed is fire-and-forget, so the counter is only a valid
  // "before" once it has stopped moving. Two consecutive equal samples (a condition wait, not a sleep).
  let quiet = null;
  let stable = 0;
  await waitFor(async () => {
    const now = await boxListReplyCount();
    if (now === quiet) stable += 1;
    else { stable = 0; quiet = now; }
    return stable >= 2;
  }, { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: 500, label: "the box's list-reply counter to stop moving" });

  catalogWatch._resetForTests();
  const beforeSweeps = await boxListReplyCount();
  const beforeCounters = catalogWatch.counters();

  for (let tick = 0; tick < 3; tick += 1) await catalog.refreshAll({});

  const afterSweeps = await boxListReplyCount();
  const afterCounters = catalogWatch.counters();

  assert.equal(afterSweeps, beforeSweeps,
    `3 sweep ticks must send ZERO {type:'list'} frames to the box, but sessionsFull['list-reply']['peer-control'].messages went ${beforeSweeps} -> ${afterSweeps}`);
  assert.equal(afterCounters.skipped.sweep - beforeCounters.skipped.sweep, 3,
    `catalogWatch.skipped.sweep must advance by exactly 3: ${JSON.stringify({ beforeCounters, afterCounters })}`);
  assert.equal(afterCounters.fetches.sweep - beforeCounters.fetches.sweep, 0,
    `catalogWatch.fetches.sweep must not move while the stream is current: ${JSON.stringify(afterCounters.fetches)}`);
  // The seed path (`fetchCatalog`) does not hold a watch; the FIRST sweep tick takes it and the
  // next two find it held. One acquire across three ticks is the idempotence claim.
  assert.equal(afterCounters.watches.held - beforeCounters.watches.held, 1,
    `three ticks must take the standing watch exactly once: ${JSON.stringify({ beforeCounters, afterCounters })}`);

  // Causal proof that the counter is live: one DIRECT requestSessionList must move it by exactly 1.
  const direct = await link.requestSessionList(_boxLink());
  assert.equal(direct && direct.ok, true, `requestSessionList: ${JSON.stringify(direct)}`);
  const afterDirect = await boxListReplyCount();
  assert.equal(afterDirect, beforeSweeps + 1,
    `the direct requestSessionList must be the ONLY list reply: ${beforeSweeps} -> ${afterDirect}`);

  // A box-side rename must reach the hub's catalog row over the STREAM -- no list request in between.
  const rows = hubRowsById();
  assert.ok(rows.size >= 1, 'the hub catalog must hold at least one box row before the rename');
  const targetId = [...rows.keys()][0];
  const title = `renamed over the stream ${Date.now()}`;

  await renameBoxSession(targetId, title);

  let last = null;
  await waitFor(() => {
    const row = hubRowsById().get(targetId);
    last = row ? { title: row.title, label: row.label } : null;
    return !!row && (row.title === title || row.label === title);
  }, { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: 100, label: `the hub catalog row ${targetId} to carry the new title` });

  const afterRename = await boxListReplyCount();
  assert.equal(afterRename, afterDirect,
    `the rename must travel on the stream alone: the box's list-reply counter moved ${afterDirect} -> ${afterRename} (hub row was ${JSON.stringify(last)})`);
});

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('a 200-step seeded box walk leaves the hub catalog equal to a fresh full box list', async () => {
  const rand = mulberry32(SEED);
  const live = [];
  const started = Date.now();
  const checkpoints = [];

  /** Wait for the hub catalog to converge on the box's own fresh full list. */
  async function assertParity(step, label) {
    let problems = ['(no sample was taken)'];
    try {
      await waitFor(async () => {
        const fresh = await freshBoxList();
        const hub = hubRowsById();
        problems = compareRows(hub, fresh);
        return problems.length === 0;
      }, { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: 250, label });
    } catch (error) {
      // Second oracle: the box's own last BROADCAST. If the hub matches that and not the solicited
      // reply, the divergence is a projection-depth difference between the box's two payload paths,
      // not a missed broadcast. Either way the diff below is the finding.
      const vsBroadcast = compareRows(hubRowsById(), _lastBroadcastRows);
      throw new Error(`stream/catalog parity failed at ${label}\n`
        + `seed=${SEED} (0x${SEED.toString(16)}) step=${step}\n`
        + `volatile fields excluded: ${VOLATILE_FIELDS.join(', ') || '(none)'}\n`
        + `--- hub catalog vs the box's solicited {type:'list'} reply (${problems.length} problem(s)) ---\n`
        + `${problems.slice(0, 40).join('\n')}\n`
        + `--- hub catalog vs the box's last BROADCAST frame (${vsBroadcast.length} problem(s)) ---\n`
        + `${vsBroadcast.slice(0, 40).join('\n')}\n`
        + `underlying: ${error.message}`);
    }
    checkpoints.push(label);
  }

  for (let step = 1; step <= WALK_STEPS; step += 1) {
    assert.ok(Date.now() - started < RUN_DEADLINE_MS,
      `the walk must stay well inside the ${HANG_GUARD_MS}ms hang guard (step ${step} at ${Date.now() - started}ms)`);

    const mutation = pickMutation(rand, live.length);
    if (mutation === 'create') {
      live.push(await createBoxSession(`walk ${step}`));
    } else if (mutation === 'rename') {
      const id = live[Math.floor(rand() * live.length)];
      await renameBoxSession(id, `walk rename step ${step}`);
    } else if (mutation === 'attention') {
      const id = live[Math.floor(rand() * live.length)];
      await dismissBoxAttention(id, rand() < 0.5);
    } else {
      const index = Math.floor(rand() * live.length);
      await killBoxSession(live[index]);
      live.splice(index, 1);
    }

    if (step % CHECKPOINT_EVERY === 0) await assertParity(step, `checkpoint after step ${step}`);
  }

  await assertParity(WALK_STEPS, 'final checkpoint after the walk');

  assert.ok(checkpoints.length >= 6,
    `needs >= 5 checkpoints during the walk plus the final one, saw ${checkpoints.length}`);
  assert.ok(live.length >= 1, 'the walk must leave at least one live session to compare');

  // The hub solicited no list of its own during the walk: this harness never calls fetchCatalog or
  // refreshAll from the walk, so every fetch trigger must still read exactly what the walk left.
  const counters = catalogWatch.counters();
  assert.equal(counters.fetches.sweep, 0,
    `the walk must not run a sweep fetch: ${JSON.stringify(counters.fetches)}`);
  assert.equal(counters.fetches.create, 0,
    `no create-triggered catalog fetch may happen in this harness: ${JSON.stringify(counters.fetches)}`);
  assert.equal(counters.fetches.kill, 0,
    `no kill-triggered catalog fetch may happen in this harness: ${JSON.stringify(counters.fetches)}`);
});

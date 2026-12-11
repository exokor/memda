'use strict';

// A peer on another BUILD FAMILY refuses every memory / conversation / population-history
// exchange (`packages/shared/storage-brand.js` answers 409 storage_brand_mismatch), so its memory and history
// never move while its Machines row looks healthy. Four facts, none of which the code could state
// before:
//   1. lib/memory-sync.js `memorySyncMemberState(instanceId)` — the per-member verdict this process
//      HOLDS, read-only: a copy, never the live entry, and no write, no timer, no DB row;
//   2. the machines row the hub already serves carries it as `memorySync: { state }`, PRESENT ONLY
//      when this process holds a verdict for that member (lib/api/machines/parts/01-self-hub.js);
//   3. the row's shared model renders ONE plain line for `brand_mismatch` and nothing otherwise
//      (public/js/machine-pool-shared.js);
//   4. the signal is display-only: the round's own verdict, retry timing and stored state are
//      unchanged by reading it.
//
// No real port, no real peer, no real brain: the local Memda and the member dials are both fakes,
// the clock is injected, and the only temp directory is the Machines route's own data dir.

// @test-inputs: ../lib/memory-sync.js ../lib/api/machines.js ../lib/api/machines/parts/01-self-hub.js ../public/js/machine-pool-shared.js ../../shared/storage-brand.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const memorySync = require('../lib/memory-sync');
const machinesApi = require('../lib/api/machines');
const shared = require('../public/js/machine-pool-shared');
const { STORAGE_BRAND, STORAGE_BRAND_HEADER } = require('@memda/shared/storage-brand');

const HUB = 'ctm-hub-3456';
const PEER = 'ctm-refused-3456';
const GOOD = 'ctm-healthy-3456';
const PEER_URL = 'http://peer-a.test:3466';
const GOOD_URL = 'http://peer-b.test:3466';
// The peer's build family: an invented brand (the real ones are build literals resolved at runtime).
const OTHER_BRAND = 'otherbrand';
const T0 = 1_760_000_000_000;

function machineRow(instanceId, url) {
  return { instanceId, url, urls: [url], enabled: 1, health: 'reachable' };
}

/** This box's own Memda: an identity, a finished clock walk, and empty feeds. */
function makeMemda() {
  const calls = [];
  return {
    calls,
    async requestJson(pathname, opts = {}) {
      calls.push({ path: pathname, method: opts.method || 'GET' });
      if (pathname === '/api/memda/sync/v2/vector') {
        return { status: 200, json: { ok: true, instanceId: HUB, clockSeedDone: true, vector: {} } };
      }
      if (pathname === '/api/memda/sync/v2/changes') return { status: 200, json: { entries: [], more: false } };
      return { status: 200, json: { ok: true } };
    },
  };
}

/**
 * The member dials. `refuse` names the origins whose serving gate answers 409
 * storage_brand_mismatch; every other origin answers with THIS box's brand and an empty feed.
 */
function makeMemberFetch({ refuse = [] } = {}) {
  const refused = new Set(refuse);
  const calls = [];
  return {
    calls,
    async fetchImpl(url, opts = {}) {
      const parsed = new URL(url);
      calls.push({ origin: parsed.origin, path: parsed.pathname, brand: (opts.headers || {})[STORAGE_BRAND_HEADER] || '' });
      if (refused.has(parsed.origin)) {
        return {
          ok: false,
          status: 409,
          headers: new Headers(),
          json: async () => ({ ok: false, error: 'storage_brand_mismatch', mine: OTHER_BRAND, theirs: STORAGE_BRAND }),
        };
      }
      const json = parsed.pathname.endsWith('/vector')
        ? { ok: true, instanceId: parsed.hostname, clockSeedDone: true, vector: {} }
        : { ok: true, entries: [], more: false };
      return { ok: true, status: 200, headers: new Headers({ [STORAGE_BRAND_HEADER]: STORAGE_BRAND }), json: async () => json };
    },
  };
}

/** One round over the two members; returns the round verdict plus the log lines it wrote. */
async function runRound() {
  const memda = makeMemda();
  const member = makeMemberFetch({ refuse: [PEER_URL] });
  const logs = [];
  const result = await memorySync.runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(PEER, PEER_URL), machineRow(GOOD, GOOD_URL)] },
    fetchImpl: member.fetchImpl,
    memda,
    env: {},
    selfInstanceId: HUB,
    storageBrand: STORAGE_BRAND,
    now: () => T0,
    log: (line) => logs.push(String(line)),
  });
  return { result, logs, member };
}

test.before(() => { memorySync._resetMemorySyncStateForTests(); });
test.after(() => { memorySync._resetMemorySyncStateForTests(); });

// ── 1/4. the round's verdict, and the accessor that reads it --------------------------------------

test('the round records brand_mismatch for the refusing peer and synced for the healthy one', async () => {
  memorySync._resetMemorySyncStateForTests();
  const { result, logs, member } = await runRound();

  assert.deepEqual(result.members.map((m) => m.state), ['brand_mismatch', 'synced']);
  assert.equal(result.members[0].error, 'storage_brand_mismatch');
  assert.equal(result.members[0].pulled, 0, 'a refused exchange moves nothing');
  assert.equal(result.members[0].pushed, 0);
  // The refusal is logged once, as it was before this signal existed.
  assert.equal(logs.length, 1);
  assert.match(logs[0], /storage brand mismatch/);
  // The refused peer was dialled with THIS box's brand, and the healthy peer was dialled too.
  assert.deepEqual([...new Set(member.calls.map((c) => c.brand))], [STORAGE_BRAND]);

  // The accessor reads exactly those two verdicts.
  assert.deepEqual(memorySync.memorySyncMemberState(PEER), { state: 'brand_mismatch' });
  assert.equal(memorySync.memorySyncMemberState(GOOD), null, 'a synced member carries nothing: the entry was cleared');
  // ...and the observability read the module already had still agrees with it.
  assert.deepEqual(memorySync.memorySyncStatus().members.map((m) => m.state), ['brand_mismatch', 'synced']);
});

test('memorySyncMemberState is read-only: it copies, never mutates, and never invents a verdict', async () => {
  memorySync._resetMemorySyncStateForTests();
  await runRound();

  const before = JSON.parse(JSON.stringify(memorySync.memorySyncStatus()));
  const first = memorySync.memorySyncMemberState(PEER);
  assert.deepEqual(first, { state: 'brand_mismatch' });

  // A caller cannot reach the module's own entry through the return value...
  first.state = 'MUTATED';
  first.extra = true;
  assert.deepEqual(memorySync.memorySyncMemberState(PEER), { state: 'brand_mismatch' }, 'the accessor hands out a copy');

  // ...and reading it (for a known or an unknown member) changes nothing at all.
  const ids = [PEER, GOOD, '', null, undefined, 'ctm-never-dialled-3456', 'ctm-hub-3456'];
  for (const id of ids) memorySync.memorySyncMemberState(id);
  assert.deepEqual(JSON.parse(JSON.stringify(memorySync.memorySyncStatus())), before, 'a read writes nothing');
  assert.equal(memorySync.memorySyncMemberState('ctm-never-dialled-3456'), null, 'an unknown member has no verdict');
  assert.equal(memorySync.memorySyncMemberState(''), null);
  assert.equal(memorySync.memorySyncMemberState(null), null);
  assert.equal(memorySync.memorySyncMemberState(undefined), null);

  // The retry timing is the round's, never the accessor's: the peer is still inside its 15 min window.
  const memda = makeMemda();
  const member = makeMemberFetch({ refuse: [PEER_URL] });
  const second = await memorySync.runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(PEER, PEER_URL)] },
    fetchImpl: member.fetchImpl,
    memda,
    env: {},
    selfInstanceId: HUB,
    storageBrand: STORAGE_BRAND,
    now: () => T0 + 60_000,
    log: () => {},
  });
  assert.equal(second.members[0].backoff, true, 'the refusal still backs the peer off for 15 min');
  assert.equal(member.calls.length, 0, 'and nothing was dialled again inside the window');
  assert.deepEqual(memorySync.memorySyncMemberState(PEER), { state: 'brand_mismatch' });
});

// ── 2. the machines row ---------------------------------------------------------------------------

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; return this; },
  };
}

// `configure()` REPLACES the machines module's deps (it is not a merge), so every case passes the
// whole set — the same shape tests/forward-unused.test.js uses.
function configureMachines(dir, overrides) {
  machinesApi.configure({
    db: { listMachineRows: () => [] },
    registry: { listMachines: () => ({ machines: [], hubNetworkSuspect: false }) },
    sendJsonResponse: (res, status, payload) => { res.writeHead(status); res.end(JSON.stringify(payload)); },
    readJsonRequestBody: async () => ({}),
    ready: Promise.resolve(),
    dataDir: dir,
    hubHomeDir: dir,
    hubEnv: {},
    now: () => T0,
    ...overrides,
  });
}

test('the machines row carries memorySync for the refused member and nothing for a healthy one', async () => {
  memorySync._resetMemorySyncStateForTests();
  await runRound();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sync-paused-row-'));
  const savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir; // the route's own data dir: no reader in this path touches a real one
  try {
    configureMachines(dir, {
      registry: {
        listMachines: () => ({
          machines: [machineRow(PEER, PEER_URL), machineRow(GOOD, GOOD_URL)],
          hubNetworkSuspect: false,
        }),
      },
    });

    const res = fakeRes();
    await machinesApi.handleMachinesList({ method: 'GET', headers: {} }, res);
    assert.equal(res.status, 200);
    const [refused, healthy] = res.body.machines;

    // The row the hub already served now names the pause: its memory and history are not moving.
    assert.deepEqual(refused.memorySync, { state: 'brand_mismatch' });
    // A healthy member carries NO key at all (like `transport`/`forwardUnused`), so the ordinary row's
    // shape is exactly what it has always been.
    assert.equal('memorySync' in healthy, false, 'a healthy row has no memorySync key');
    assert.equal(healthy.health, 'reachable', 'and it is otherwise the row it always was');
    // The row carries nothing else about the refusal: no brands, no error text, no token.
    assert.deepEqual(Object.keys(refused.memorySync), ['state']);
  } finally {
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the row read goes through the injected seam, and an unreadable one claims nothing', async () => {
  memorySync._resetMemorySyncStateForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sync-paused-seam-'));
  const savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  const rows = [machineRow(PEER, PEER_URL), machineRow(GOOD, GOOD_URL)];
  try {
    // Injected double (the neighbouring facades' own seam): only PEER has a verdict.
    configureMachines(dir, {
      memorySync: { memorySyncMemberState: (id) => (id === PEER ? { state: 'brand_mismatch' } : null) },
      registry: { listMachines: () => ({ machines: rows, hubNetworkSuspect: false }) },
    });
    const injected = fakeRes();
    await machinesApi.handleMachinesList({ method: 'GET', headers: {} }, injected);
    assert.equal(injected.body.machines[0].memorySync.state, 'brand_mismatch');
    assert.equal('memorySync' in injected.body.machines[1], false);

    // A module that throws, or one without the accessor, is "nothing known" — never a failed list.
    for (const broken of [{ memorySyncMemberState: () => { throw new Error('unreadable'); } }, {}]) {
      configureMachines(dir, {
        memorySync: broken,
        registry: { listMachines: () => ({ machines: rows, hubNetworkSuspect: false }) },
      });
      const res = fakeRes();
      await machinesApi.handleMachinesList({ method: 'GET', headers: {} }, res);
      assert.equal(res.status, 200);
      for (const row of res.body.machines) assert.equal('memorySync' in row, false);
    }

    // And a non-brand verdict is still reported verbatim — the row names the state it holds, and only
    // the renderer decides which states get a line.
    configureMachines(dir, {
      memorySync: { memorySyncMemberState: () => ({ state: 'unreachable' }) },
      registry: { listMachines: () => ({ machines: rows, hubNetworkSuspect: false }) },
    });
    const other = fakeRes();
    await machinesApi.handleMachinesList({ method: 'GET', headers: {} }, other);
    assert.deepEqual(other.body.machines[0].memorySync, { state: 'unreachable' });
  } finally {
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 3. the row's shared model ---------------------------------------------------------------------

test('the row model renders the pause line only for brand_mismatch', () => {
  const line = 'Memory and history sync paused: this machine runs a different build family.';
  assert.equal(shared.MACHINE_SYNC_PAUSED_TEXT, line);
  assert.equal(shared.MACHINE_SYNC_PAUSED_STATE, 'brand_mismatch');

  const refused = { instanceId: PEER, displayName: 'peer-a', memorySync: { state: 'brand_mismatch' } };
  assert.equal(shared.machineMemorySyncPaused(refused), true);
  const html = shared.machineMemorySyncNoteHtml(refused, {});
  assert.match(html, /Memory and history sync paused: this machine runs a different build family\./);
  assert.match(html, /data-machine-sync-paused="true"/);
  // Display only: the line carries no transport, no link and no handler of its own.
  assert.doesNotMatch(html, /fetch\(|XMLHttpRequest|onclick|href=|action=/);
  // The caller may hand in its own surface class; the default names both surfaces' note class.
  assert.match(shared.machineMemorySyncNoteHtml(refused, { className: 'mp-note' }), /class="mp-note"/);
  assert.match(html, /class="mpc-note mp-note"/);

  // Every other row renders NOTHING — the healthy member, an unknown state, no verdict at all.
  for (const row of [
    { instanceId: GOOD, memorySync: { state: 'synced' } },
    { instanceId: GOOD, memorySync: { state: 'unreachable' } },
    { instanceId: GOOD, memorySync: null },
    { instanceId: GOOD },
    null,
    undefined,
  ]) {
    assert.equal(shared.machineMemorySyncPaused(row), false);
    assert.equal(shared.machineMemorySyncNoteHtml(row, {}), '');
  }
  // A row whose state is not a string is not a verdict either.
  assert.equal(shared.machineMemorySyncNoteHtml({ instanceId: PEER, memorySync: { state: 7 } }, {}), '');
});

test('the Machines card status shows the paused line for a brand_mismatch row, and Online otherwise', () => {
  const shared = require('../public/js/machine-pool-shared.js');
  const vm = require('../public/js/machines-view-model.js');
  const now = Date.now();
  const base = { instanceId: 'ctm-box-a-1', health: 'reachable', lastSeenAt: now - 1000, stats: { checkedAt: now - 1000 } };
  const paused = vm.machinesCardStatus({ ...base, memorySync: { state: shared.MACHINE_SYNC_PAUSED_STATE } }, { now });
  assert.strictEqual(paused.text, shared.MACHINE_SYNC_PAUSED_TEXT);
  assert.strictEqual(paused.tone, 'warn');
  const synced = vm.machinesCardStatus({ ...base, memorySync: { state: 'synced' } }, { now });
  assert.notStrictEqual(synced.text, shared.MACHINE_SYNC_PAUSED_TEXT);
  const plain = vm.machinesCardStatus(base, { now });
  assert.notStrictEqual(plain.text, shared.MACHINE_SYNC_PAUSED_TEXT);
});

// ── 4. The conversation leg's window exclusion is its own state, with its own line ─────────
// A peer the OPEN brand window names is refused on the CONVERSATION leg only (memory sync to the same
// peer goes on as normal), so it is a SECOND paused-style state — the build-family pause above says
// "memory and history sync paused", which would be a false statement about this row.

test('the row model renders the conversation-exclusion line for excluded_window, and nothing else', () => {
  const line = 'Conversation history is paused: this machine is excluded during a brand window.';
  assert.equal(shared.MACHINE_CONVERSATION_EXCLUDED_STATE, 'excluded_window');
  assert.equal(shared.MACHINE_CONVERSATION_EXCLUDED_TEXT, line);

  const row = { instanceId: PEER, displayName: 'peer-a', memorySync: { state: 'excluded_window' } };
  assert.equal(shared.machineConversationExcluded(row), true);
  // The build-family pause predicate does NOT fire for it: the two lines are distinct statements.
  assert.equal(shared.machineMemorySyncPaused(row), false);
  assert.deepEqual(shared.machineMemorySyncPausedStatus(row), { text: line, tone: 'warn', section: '' });
  const html = shared.machineMemorySyncNoteHtml(row, {});
  assert.match(html, /Conversation history is paused: this machine is excluded during a brand window\./);
  assert.match(html, /data-machine-conversation-excluded="true"/);
  // Display only: no transport, no link, no handler of its own.
  assert.doesNotMatch(html, /fetch\(|XMLHttpRequest|onclick|href=|action=/);
  assert.match(shared.machineMemorySyncNoteHtml(row, { className: 'mp-note' }), /class="mp-note"/);

  // Every other state renders NOTHING here (the build-family pause has its own line, above).
  for (const other of [
    { instanceId: GOOD, memorySync: { state: 'synced' } },
    { instanceId: GOOD, memorySync: { state: 'unreachable' } },
    { instanceId: GOOD, memorySync: null },
    { instanceId: GOOD, memorySync: { state: 7 } },
    { instanceId: GOOD },
    null,
    undefined,
  ]) {
    assert.equal(shared.machineConversationExcluded(other), false);
    assert.equal(shared.machineMemorySyncPaused(other), false);
    assert.equal(shared.machineMemorySyncPausedStatus(other), null);
  }
});

test('the Machines card status shows the conversation-exclusion line for an excluded row, and Online otherwise', () => {
  const vm = require('../public/js/machines-view-model.js');
  const now = Date.now();
  const base = { instanceId: 'ctm-box-a-1', health: 'reachable', lastSeenAt: now - 1000, stats: { checkedAt: now - 1000 } };
  const excluded = vm.machinesCardStatus({ ...base, memorySync: { state: shared.MACHINE_CONVERSATION_EXCLUDED_STATE } }, { now });
  assert.strictEqual(excluded.text, shared.MACHINE_CONVERSATION_EXCLUDED_TEXT);
  assert.strictEqual(excluded.tone, 'warn');
  const synced = vm.machinesCardStatus({ ...base, memorySync: { state: 'synced' } }, { now });
  assert.notStrictEqual(synced.text, shared.MACHINE_CONVERSATION_EXCLUDED_TEXT);
});

test('the Machines row carries the conversation-exclusion verdict verbatim', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sync-excluded-row-'));
  const savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    configureMachines(dir, {
      memorySync: { memorySyncMemberState: (id) => (id === PEER ? { state: 'excluded_window' } : null) },
      registry: {
        listMachines: () => ({ machines: [machineRow(PEER, PEER_URL), machineRow(GOOD, GOOD_URL)], hubNetworkSuspect: false }),
      },
    });
    const res = fakeRes();
    await machinesApi.handleMachinesList({ method: 'GET', headers: {} }, res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.machines[0].memorySync, { state: 'excluded_window' });
    assert.equal('memorySync' in res.body.machines[1], false, 'a healthy row still carries no key');
  } finally {
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

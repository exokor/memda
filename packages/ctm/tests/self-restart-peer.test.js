'use strict';
// @test-inputs: ../lib/hub-bridge-self-restart-op.js ../lib/self-restart-peer.js ../lib/hub-bridge-ops.js

// The second vantage and pool lease
// (the peer-side view of the same watchdog).
//
// The hub half is exercised through the REAL accept path (`lib/hub-bridge.js#handleRequest`) with an
// INJECTED probe and an INJECTED registry read, so what is asserted is the op's own contract — the
// caller is the LINK's machine id, `args.machine` is never consulted — rather than a mock's.
//
// Hermetic: every ledger/incident path is under os.tmpdir()/mkdtempSync(); no process.env is
// set at module top level; every handle opened is closed.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const hubBridge = require('../lib/hub-bridge');
const { registerHostOps } = require('../lib/hub-bridge-ops');
const {
  createSelfRestartOps,
  registerSelfRestartOps,
  getSharedSelfRestartOps,
  _resetSharedForTests,
  _sharedSelfRestartOpsInfo,
  POOL_SPACING_MS,
  POOL_DAILY_CAP,
  AGENT_PER_KEY_MS,
  AGENT_POOL_DAILY_CAP,
  AGENT_LOCAL_DAILY_CAP,
  INCIDENT_MAX_BYTES,
  PROBE_TIMEOUT_MS,
} = require('../lib/hub-bridge-self-restart-op');
const { createSelfRestartPeer } = require('../lib/self-restart-peer');
// Moved here from self-restart-agent.test.js, reach cut — see that file's requires
// note): these three tests need the REAL ops instance, and this file already loads
// lib/hub-bridge-self-restart-op.js, so the reach is counted once. The launcher and its fakes come
// along so the assertions are the ones the agent test ran, unchanged.
const { createSelfRestartAgent, AGENT } = require('../lib/self-restart-agent');
const { spawnOneOff } = require('../lib/oneoff/spawn');
const { briefFor } = require('../lib/self-restart-agent-brief');
const { debuggerNames } = require('../lib/self-restart-agent-effects');

const BOX_A = 'box-a';
const BOX_B = 'box-b';
const HUB = 'hub-one';

const tmpDirs = [];
function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** A configured hub bridge whose reach-link store is the empty one (no link is a reach link here). */
function freshBridge() {
  hubBridge._resetForTests();
  hubBridge.configure({
    now: () => Date.now(),
    getMirrorSessionMachine: () => null,
    getLinkStore: () => ({ live: () => null }),
  });
  return hubBridge;
}

/** One hub-bridge frame served by the REAL accept path; the identity rides the LINK, never the body. */
async function sendFrame(machineInstanceId, op, args) {
  let reply = null;
  await hubBridge.handleRequest(
    { machineInstanceId },
    { type: 'hub-bridge-request', v: hubBridge.BRIDGE_VERSION, rid: `r-${Math.random().toString(16).slice(2)}`, callerSessionId: '', op, args },
    (body) => { reply = body; },
  );
  return reply;
}

/** The box-side view of a hub reply: exactly the `{ ok, result } | { ok, error }` shape `call()` returns. */
function boxView(reply) {
  return reply && reply.ok === true ? { ok: true, result: reply.result } : { ok: false, error: reply && reply.error };
}

// =============================================================================================
// The vantage op probes the CALLER's row and nothing else
// =============================================================================================

test('selfRestart.vantage probes the caller\'s own row and ignores args.machine', async () => {
  const bridge = freshBridge();
  const probed = [];
  const instance = registerSelfRestartOps(bridge, {
    dataDir: tmpDir('ctm-ss-op-vantage-'),
    probe: async (row, options) => {
      probed.push({ row, options });
      return { ok: true, url: 'http://probe.example.invalid:1/livez' };
    },
    listMachines: () => [
      { instanceId: BOX_A, url: 'http://a.example.invalid:1', lastSeenAt: 111 },
      { instanceId: 'another-member', url: 'http://other.example.invalid:1', lastSeenAt: 222 },
    ],
  });
  assert.equal(typeof instance.localLease, 'function');

  // The caller IS box-a; the body names another member. The other member must never be dialled.
  const reply = await sendFrame(BOX_A, 'selfRestart.vantage', { machine: 'another-member' });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.result.reached, true);
  assert.equal(reply.result.code, '');
  assert.equal(reply.result.url, 'http://probe.example.invalid:1/livez');
  assert.equal(reply.result.lastSeenAt, 111);
  assert.equal(typeof reply.result.latencyMs, 'number');
  assert.equal(typeof reply.result.at, 'number');

  assert.equal(probed.length, 1, 'exactly one probe');
  assert.equal(probed[0].row.instanceId, BOX_A, 'the probe targeted the caller\'s row');
  assert.deepEqual(probed[0].options, { timeoutMs: PROBE_TIMEOUT_MS });
});

test('a row that resets after accept is reached:false carrying the probe\'s code', async () => {
  const bridge = freshBridge();
  registerSelfRestartOps(bridge, {
    dataDir: tmpDir('ctm-ss-op-reset-'),
    probe: async () => ({ ok: false, code: 'ECONNRESET', url: 'http://a.example.invalid:1' }),
    listMachines: () => [{ instanceId: BOX_A, url: 'http://a.example.invalid:1', lastSeenAt: 5 }],
  });

  const reply = await sendFrame(BOX_A, 'selfRestart.vantage', {});
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.result.reached, false);
  assert.equal(reply.result.code, 'ECONNRESET');
  assert.equal(reply.result.url, 'http://a.example.invalid:1');
});

test('a caller with no registry row answers machine_unknown and never dials', async () => {
  const bridge = freshBridge();
  let probes = 0;
  registerSelfRestartOps(bridge, {
    dataDir: tmpDir('ctm-ss-op-unknown-'),
    probe: async () => { probes += 1; return { ok: true, url: '' }; },
    listMachines: () => [{ instanceId: BOX_A, url: '', lastSeenAt: 0 }],
  });

  const reply = await sendFrame('ghost-machine', 'selfRestart.vantage', {});
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.result.reached, false);
  assert.equal(reply.result.code, 'machine_unknown');
  assert.equal(probes, 0);
});

test('all four ops are registered tier none + machine-scoped, and a link with no identity is refused', async () => {
  const bridge = freshBridge();
  registerSelfRestartOps(bridge, {
    dataDir: tmpDir('ctm-ss-op-registry-'),
    probe: async () => ({ ok: true, url: '' }),
    listMachines: () => [],
  });
  const names = bridge.listOps();
  for (const op of ['selfRestart.vantage', 'selfRestart.lease', 'selfRestart.incident', 'selfRestart.agentLease']) {
    assert.ok(names.includes(op), `${op} is registered (${names.filter((n) => n.startsWith('selfRestart.')).join(', ')})`);
  }
  // The ops deliberately do NOT join the relay op lists: the box reaches a connected hub by `machine`
  // (lib/hub-bridge-box.js `_matchHub` → the plain `_send` lane), so those lanes are not involved.
  for (const op of ['selfRestart.vantage', 'selfRestart.lease', 'selfRestart.incident', 'selfRestart.agentLease']) {
    assert.equal(bridge.RELAYABLE_OPS.includes(op), false, `${op} is not a relay-lane op`);
    assert.equal(bridge.MACHINE_SCOPED_RELAY_OPS.includes(op), false, `${op} is not a relay-lane machine-scoped op`);
  }

  // A machine-scoped op needs an attested link identity: no session is required, but no id is refused.
  const anonymous = await sendFrame('', 'selfRestart.vantage', {});
  assert.equal(anonymous.ok, false);
  assert.equal(anonymous.error.code, 'bad_request');

  // An op name this hub does not know is `op_unknown` — the answer an OLD hub gives, which the peer
  // must read as "no usable answer".
  const unknown = await sendFrame(BOX_A, 'selfRestart.nope', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'op_unknown');
});

// =============================================================================================
// The pool ledger
// =============================================================================================

test('a second machine inside the 15 min pool spacing window is refused pool_spacing', async () => {
  const bridge = freshBridge();
  const dir = tmpDir('ctm-ss-lease-spacing-');
  let clock = 1_000_000;
  registerSelfRestartOps(bridge, { dataDir: dir, now: () => clock, probe: async () => ({ ok: true, url: '' }), listMachines: () => [] });

  const first = await sendFrame(BOX_A, 'selfRestart.lease', { cause: 'fd_exhausted', restartId: 'r-1' });
  assert.equal(first.result.verdict, 'granted', JSON.stringify(first));
  assert.equal(first.result.machineId, BOX_A);

  clock += POOL_SPACING_MS - 1;
  const second = await sendFrame(BOX_B, 'selfRestart.lease', { cause: 'main_timeout' });
  assert.equal(second.result.verdict, 'pool_spacing', JSON.stringify(second));

  // The same machine is never spaced against ITSELF — the local budget governs that.
  const again = await sendFrame(BOX_A, 'selfRestart.lease', { cause: 'fd_exhausted' });
  assert.equal(again.result.verdict, 'granted', JSON.stringify(again));

  clock += POOL_SPACING_MS + 1;
  const later = await sendFrame(BOX_B, 'selfRestart.lease', { cause: 'main_timeout' });
  assert.equal(later.result.verdict, 'granted', JSON.stringify(later));
});

test('the pool cap refuses the 7th grant in 24 h (and a cap denial escalates)', async () => {
  const bridge = freshBridge();
  const dir = tmpDir('ctm-ss-lease-cap-');
  let clock = 2_000_000;
  registerSelfRestartOps(bridge, { dataDir: dir, now: () => clock, probe: async () => ({ ok: true, url: '' }), listMachines: () => [] });

  const verdicts = [];
  let lastGrantAt = 0;
  for (let i = 0; i < POOL_DAILY_CAP + 1; i += 1) {
    // 16 min apart: past the spacing window, inside 24 h.
    const reply = await sendFrame(`box-${i}`, 'selfRestart.lease', { cause: 'fd_exhausted' });
    verdicts.push(reply.result.verdict);
    if (reply.result.verdict === 'granted') lastGrantAt = clock;
    clock += 16 * 60_000;
  }
  assert.deepEqual(verdicts, ['granted', 'granted', 'granted', 'granted', 'granted', 'granted', 'pool_cap'], verdicts.join(','));

  // A full 24 h after the last grant the window empties and the pool can grant again.
  clock = lastGrantAt + 24 * 3600_000 + 1;
  const after = await sendFrame('box-late', 'selfRestart.lease', { cause: 'fd_exhausted' });
  assert.equal(after.result.verdict, 'granted', JSON.stringify(after));
});

test('the ledger file survives re-creating the op module over the same dir', async () => {
  const bridge = freshBridge();
  const dir = tmpDir('ctm-ss-ledger-reload-');
  const clock = 3_000_000;
  const deps = { dataDir: dir, now: () => clock, probe: async () => ({ ok: true, url: '' }), listMachines: () => [] };

  const first = createSelfRestartOps(deps);
  assert.equal((await first.localLease({ cause: 'fd_exhausted', machineId: BOX_A })).verdict, 'granted');

  // A brand-new module instance over the SAME directory sees the first machine's row.
  const second = createSelfRestartOps(deps);
  const out = await second.localLease({ cause: 'main_timeout', machineId: BOX_B });
  assert.equal(out.verdict, 'pool_spacing', JSON.stringify(out));

  // The file is a plain JSON ledger, and it is the hub's own data dir that holds it.
  const ledgerPath = path.join(dir, 'self-restart', 'pool-ledger.json');
  assert.equal(second._paths.ledgerPath, ledgerPath);
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledger.v, 1);
  assert.equal(ledger.restarts.length, 1);
  assert.equal(ledger.restarts[0].machineId, BOX_A);

  // A third instance still reads it (no in-memory row cache anywhere).
  const third = createSelfRestartOps(deps);
  assert.equal((await third.localLease({ cause: 'fd_exhausted', machineId: 'box-c' })).verdict, 'pool_spacing');
});

test('rows older than 24 h are pruned on the next touch', async () => {
  const dir = tmpDir('ctm-ss-ledger-prune-');
  let clock = 4_000_000;
  const ops = createSelfRestartOps({ dataDir: dir, now: () => clock, probe: async () => ({ ok: true, url: '' }), listMachines: () => [] });

  assert.equal((await ops.localLease({ cause: 'fd_exhausted', machineId: BOX_A })).verdict, 'granted');
  clock += 24 * 3600_000 + 1;
  // Past the window: box-b is not spaced against the stale box-a row...
  assert.equal((await ops.localLease({ cause: 'main_timeout', machineId: BOX_B })).verdict, 'granted');
  // ...and the pruned row is gone from the file entirely.
  const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'self-restart', 'pool-ledger.json'), 'utf8'));
  assert.deepEqual(ledger.restarts.map((row) => row.machineId), [BOX_B]);
});

test('a hub\'s own restart takes the lease in-process, spaced against the boxes it granted', async () => {
  const dir = tmpDir('ctm-ss-local-lease-');
  let clock = 5_000_000;
  const ops = createSelfRestartOps({
    dataDir: dir, now: () => clock, probe: async () => ({ ok: true, url: '' }),
    listMachines: () => [], selfInstanceId: () => 'hub-self',
  });

  assert.equal((await ops.localLease({ cause: 'fd_exhausted', machineId: BOX_A })).verdict, 'granted');
  clock += 60_000;
  const own = await ops.localLease({ cause: 'fd_exhausted' });
  assert.equal(own.machineId, 'hub-self');
  assert.equal(own.verdict, 'pool_spacing', 'the hub\'s own restart is spaced against the box it just granted');
});

// =============================================================================================
// The incident and the agent lease
// =============================================================================================

test('selfRestart.incident stores the incident and acks', async () => {
  const bridge = freshBridge();
  const dir = tmpDir('ctm-ss-incident-');
  const seen = [];
  registerSelfRestartOps(bridge, {
    dataDir: dir,
    now: () => 7_000_000,
    probe: async () => ({ ok: true, url: '' }),
    listMachines: () => [],
    onIncident: (incident, meta) => seen.push({ incident, meta }),
  });

  const incident = { key: `${BOX_A}:fd_exhausted`, trigger: 'fd_exhausted', cause: 'fd_exhausted', evidence: { fd: { soft: 64 } }, build: 'abc123' };
  const reply = await sendFrame(BOX_A, 'selfRestart.incident', incident);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.result.acked, true);
  assert.equal(reply.result.machineId, BOX_A);

  assert.equal(seen.length, 1, 'the injected launcher hook ran once');
  assert.deepEqual(seen[0].incident, incident);
  assert.equal(seen[0].meta.machineId, BOX_A);

  const stored = JSON.parse(fs.readFileSync(reply.result.path, 'utf8'));
  assert.equal(stored.v, 1);
  assert.equal(stored.machineId, BOX_A);
  assert.equal(stored.key, incident.key);
  assert.deepEqual(stored.incident, incident);
  assert.ok(reply.result.path.startsWith(path.join(dir, 'self-restart', 'incidents')), reply.result.path);
});

test('an incident over 64 KiB is refused incident_too_large', async () => {
  const bridge = freshBridge();
  const dir = tmpDir('ctm-ss-incident-big-');
  registerSelfRestartOps(bridge, { dataDir: dir, probe: async () => ({ ok: true, url: '' }), listMachines: () => [] });

  const ok = await sendFrame(BOX_A, 'selfRestart.incident', { key: 'k', blob: 'x'.repeat(INCIDENT_MAX_BYTES - 512) });
  assert.equal(ok.ok, true, 'just under the cap is stored');
  const tooBig = await sendFrame(BOX_A, 'selfRestart.incident', { key: 'k', blob: 'x'.repeat(INCIDENT_MAX_BYTES + 1) });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.error.code, 'incident_too_large');
});

test('a launcher hook that throws never fails the ack (the incident is already stored)', async () => {
  const bridge = freshBridge();
  const dir = tmpDir('ctm-ss-incident-hook-');
  const logged = [];
  registerSelfRestartOps(bridge, {
    dataDir: dir,
    probe: async () => ({ ok: true, url: '' }),
    listMachines: () => [],
    log: (event) => logged.push(event),
    onIncident: () => { throw new Error('launcher exploded'); },
  });

  const reply = await sendFrame(BOX_A, 'selfRestart.incident', { key: 'k' });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.result.acked, true);
  assert.ok(logged.includes('self-restart.incident-hook-failed'), logged.join(','));
});

test('selfRestart.agentLease is per_key, then pool_cap', async () => {
  const bridge = freshBridge();
  const dir = tmpDir('ctm-ss-agent-lease-');
  const clock = 8_000_000;
  registerSelfRestartOps(bridge, { dataDir: dir, now: () => clock, probe: async () => ({ ok: true, url: '' }), listMachines: () => [] });

  const first = await sendFrame(BOX_A, 'selfRestart.agentLease', { key: `${BOX_A}:fd_exhausted` });
  assert.equal(first.result.verdict, 'granted', JSON.stringify(first));

  // A machine never burns another machine's key: box-b re-using box-a's exact key text is its own row.
  assert.equal((await sendFrame(BOX_B, 'selfRestart.agentLease', { key: `${BOX_A}:fd_exhausted` })).result.verdict, 'granted');

  // The SAME machine on the SAME key inside the window is per_key (and consumes no pool row).
  const repeat = await sendFrame(BOX_A, 'selfRestart.agentLease', { key: `${BOX_A}:fd_exhausted` });
  assert.equal(repeat.result.verdict, 'per_key');

  // Distinct keys: the pool cap is AGENT_POOL_DAILY_CAP (3) per 24 h.
  assert.equal((await sendFrame('box-c', 'selfRestart.agentLease', { key: 'box-c:fd_exhausted' })).result.verdict, 'granted');
  assert.equal((await sendFrame('box-d', 'selfRestart.agentLease', { key: 'box-d:fd_exhausted' })).result.verdict, 'pool_cap');

  assert.equal(AGENT_POOL_DAILY_CAP, 3);
  assert.equal(AGENT_LOCAL_DAILY_CAP, 1);

  // The per-key window is its own tunable: with the pool cap raised and the key window short, the same
  // key is eligible again as soon as the key window elapses.
  const bridge2 = freshBridge();
  let clock2 = 9_000_000;
  registerSelfRestartOps(bridge2, {
    dataDir: tmpDir('ctm-ss-agent-keywindow-'),
    now: () => clock2,
    probe: async () => ({ ok: true, url: '' }),
    listMachines: () => [],
    agentPerKeyMs: 60_000,
    agentPoolDailyCap: 10,
  });
  const key = `${BOX_A}:fd_exhausted`;
  assert.equal((await sendFrame(BOX_A, 'selfRestart.agentLease', { key })).result.verdict, 'granted');
  assert.equal((await sendFrame(BOX_A, 'selfRestart.agentLease', { key })).result.verdict, 'per_key');
  clock2 += 60_001;
  assert.equal((await sendFrame(BOX_A, 'selfRestart.agentLease', { key })).result.verdict, 'granted');
  assert.equal(AGENT_PER_KEY_MS, 24 * 3600_000);
});

// =============================================================================================
// The box-side peer client
// =============================================================================================

/** A peer whose `call` is a plain stub; records every request. */
function stubPeer(handler, extra = {}) {
  const calls = [];
  const peer = createSelfRestartPeer({
    call: async (req) => { calls.push(req); return handler(req); },
    listHubs: () => [{ hubInstanceId: HUB, hubDisplayName: 'hub-one' }],
    now: () => 1_000_000,
    ...extra,
  });
  return { peer, calls };
}

test('every answering hub unreached is confirmed; any reachable hub is peer_disagrees', async () => {
  const unreached = stubPeer(async () => ({ ok: true, result: { reached: false, code: 'ECONNRESET', latencyMs: 4, url: 'http://a', at: 999, lastSeenAt: 5 } }));
  const confirmed = await unreached.peer.askVantage({ cause: 'fd_exhausted' });
  assert.equal(confirmed.verdict, 'confirmed', JSON.stringify(confirmed));
  assert.equal(confirmed.hubs[0].reached, false);
  assert.equal(confirmed.hubs[0].code, 'ECONNRESET');
  assert.equal(confirmed.hubs[0].hubInstanceId, HUB);
  assert.equal(unreached.calls[0].machine, HUB, 'the hub is addressed by its instance id');
  assert.equal(unreached.calls[0].callerSessionId, '', 'a machine-scoped op carries no caller session');
  assert.equal(unreached.calls[0].op, 'selfRestart.vantage');
  assert.equal(unreached.calls[0].source, 'self-restart');

  const reached = stubPeer(async () => ({ ok: true, result: { reached: true, code: '', latencyMs: 2, url: 'http://a', at: 999, lastSeenAt: 5 } }));
  assert.equal((await reached.peer.askVantage({ cause: 'fd_exhausted' })).verdict, 'peer_disagrees');

  // Two hubs, one answering unreached and one old: "every hub that ANSWERED says reached:false".
  const mixed = stubPeer(async (req) => (req.machine === HUB
    ? { ok: true, result: { reached: false, code: '', latencyMs: 1, url: '', at: 1, lastSeenAt: 0 } }
    : { ok: false, error: { code: 'op_unknown', message: 'unknown bridge op' } }), {
    listHubs: () => [{ hubInstanceId: HUB }, { hubInstanceId: 'hub-old' }],
  });
  assert.equal((await mixed.peer.askVantage({})).verdict, 'confirmed');
});

test('no hub, a deadline, or only an old hub answering op_unknown is no_peer', async () => {
  const noHub = createSelfRestartPeer({ call: async () => ({ ok: true, result: { reached: true } }), listHubs: () => [] });
  assert.equal((await noHub.askVantage({})).verdict, 'no_peer');

  const old = stubPeer(async () => ({ ok: false, error: { code: 'op_unknown', message: 'unknown bridge op: selfRestart.vantage' } }));
  const oldVerdict = await old.peer.askVantage({});
  assert.equal(oldVerdict.verdict, 'no_peer');
  assert.equal(oldVerdict.hubs[0].reached, null);
  assert.equal(oldVerdict.hubs[0].code, 'op_unknown');

  // A hub that never settles inside the deadline is no_peer too. The causal barrier is the promise
  // itself: it can only resolve at all because the ask is bounded, so no elapsed-time assertion is
  // needed (and none is made).
  const hung = createSelfRestartPeer({
    call: () => new Promise(() => {}),
    listHubs: () => [{ hubInstanceId: HUB }],
    deadlineMs: 40,
  });
  const hungVerdict = await hung.askVantage({});
  assert.equal(hungVerdict.verdict, 'no_peer');
  assert.equal(hungVerdict.hubs[0].code, 'hub_deadline');

  // A lister that throws is "no hub link", never a thrown ask.
  const broken = createSelfRestartPeer({ call: async () => ({ ok: true, result: {} }), listHubs: () => { throw new Error('no catalog'); } });
  assert.equal((await broken.askVantage({})).verdict, 'no_peer');
});

test('the lease is granted only when every answering hub grants; no hub is local_fallback', async () => {
  const grant = stubPeer(async () => ({ ok: true, result: { verdict: 'granted', at: 1_000_000, machineId: BOX_A } }));
  assert.equal((await grant.peer.askLease({ cause: 'fd_exhausted', restartId: 'r-1' })).verdict, 'granted');
  assert.deepEqual(grant.calls[0].args, { cause: 'fd_exhausted', restartId: 'r-1' });

  const spacing = stubPeer(async () => ({ ok: true, result: { verdict: 'pool_spacing', at: 1_000_000 } }));
  assert.equal((await spacing.peer.askLease({ cause: 'fd_exhausted' })).verdict, 'pool_spacing');

  const capWins = stubPeer(async (req) => ({ ok: true, result: { verdict: req.machine === HUB ? 'pool_cap' : 'granted', at: 1_000_000 } }), {
    listHubs: () => [{ hubInstanceId: HUB }, { hubInstanceId: 'hub-two' }],
  });
  assert.equal((await capWins.peer.askLease({ cause: 'fd_exhausted' })).verdict, 'pool_cap');

  const noHub = createSelfRestartPeer({ call: async () => ({ ok: true, result: {} }), listHubs: () => [] });
  assert.equal((await noHub.askLease({ cause: 'fd_exhausted' })).verdict, 'local_fallback');

  const oldHub = stubPeer(async () => ({ ok: false, error: { code: 'op_unknown' } }));
  assert.equal((await oldHub.peer.askLease({ cause: 'fd_exhausted' })).verdict, 'local_fallback');
});

test('the peer ALWAYS consults the in-process lease, and its denial is never overridden', async () => {
  const localCalls = [];
  const { peer } = stubPeer(async () => ({ ok: true, result: { verdict: 'granted', at: 1_000_000 } }), {
    localLease: async (args) => { localCalls.push(args); return { verdict: 'granted' }; },
  });
  const granted = await peer.askLease({ cause: 'fd_exhausted', restartId: 'r-9' });
  assert.equal(granted.verdict, 'granted');
  assert.deepEqual(localCalls, [{ cause: 'fd_exhausted', restartId: 'r-9' }], 'the hub\'s own ledger was consulted');
  assert.equal(granted.local, 'granted');

  const capped = stubPeer(async () => ({ ok: true, result: { verdict: 'granted', at: 1_000_000 } }), {
    localLease: async () => ({ verdict: 'pool_cap' }),
  });
  assert.equal((await capped.peer.askLease({ cause: 'fd_exhausted' })).verdict, 'pool_cap', 'the local ledger downgrades a hub grant');

  // A local lease that throws has no opinion and never breaks the ask.
  const boom = stubPeer(async () => ({ ok: true, result: { verdict: 'granted', at: 1_000_000 } }), {
    localLease: async () => { throw new Error('ledger unwritable'); },
  });
  assert.equal((await boom.peer.askLease({ cause: 'fd_exhausted' })).verdict, 'granted');
});

test('the agent lease is granted, per_key or pool_cap; no hub is local_fallback', async () => {
  const grant = stubPeer(async () => ({ ok: true, result: { verdict: 'granted', at: 1 } }));
  assert.equal((await grant.peer.askAgentLease({ key: `${BOX_A}:fd_exhausted` })).verdict, 'granted');
  assert.deepEqual(grant.calls[0].args, { key: `${BOX_A}:fd_exhausted` });

  const perKey = stubPeer(async () => ({ ok: true, result: { verdict: 'per_key', at: 1 } }));
  assert.equal((await perKey.peer.askAgentLease({ key: 'k' })).verdict, 'per_key');

  const poolCap = stubPeer(async () => ({ ok: true, result: { verdict: 'pool_cap', at: 1 } }));
  assert.equal((await poolCap.peer.askAgentLease({ key: 'k' })).verdict, 'pool_cap');

  const noHub = createSelfRestartPeer({ call: async () => ({ ok: true, result: {} }), listHubs: () => [] });
  assert.equal((await noHub.askAgentLease({ key: 'k' })).verdict, 'local_fallback');
});

test('the box resends the incident until a hub acks', async () => {
  let up = false;
  const calls = [];
  const { peer } = stubPeer(async (req) => {
    calls.push(req);
    if (!up) return { ok: false, error: { code: 'hub_unreachable' } };
    return { ok: true, result: { acked: true, at: 1_000_000, machineId: BOX_A, key: 'k' } };
  });

  const incident = { key: `${BOX_A}:fd_exhausted`, trigger: 'fd_exhausted' };
  const first = await peer.reportIncident(incident);
  assert.equal(first.acked, false, 'an unreachable hub leaves the incident unacked, so the caller resends');

  up = true;
  const second = await peer.reportIncident(incident);
  assert.equal(second.acked, true);
  assert.equal(second.hubInstanceId, HUB);
  assert.equal(calls.length, 2, 'the resend really went out again');
  assert.deepEqual(calls[1].args, incident);
  assert.equal(calls[1].op, 'selfRestart.incident');

  const noHub = createSelfRestartPeer({ call: async () => ({ ok: true, result: { acked: true } }), listHubs: () => [] });
  assert.equal((await noHub.reportIncident(incident)).acked, false);
});

test('the ledger file is written atomically (no temp file left behind)', async () => {
  const dir = tmpDir('ctm-ss-ledger-atomic-');
  const ops = createSelfRestartOps({ dataDir: dir, now: () => 11_000_000, probe: async () => ({ ok: true, url: '' }), listMachines: () => [] });
  await ops.localLease({ cause: 'fd_exhausted', machineId: BOX_A });
  await ops.localAgentLease({ key: `${BOX_A}:fd_exhausted` });

  const own = fs.readdirSync(path.join(dir, 'self-restart'));
  assert.deepEqual(own, ['pool-ledger.json'], `only the ledger is present: ${own.join(', ')}`);
  const snapshot = ops.snapshot();
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.ledgerPath, path.join(dir, 'self-restart', 'pool-ledger.json'));
});

// =============================================================================================
// ONE ops instance per process: the op path and the in-process pair
// must share one serialising write chain, not merely one ledger file
// =============================================================================================

test('getSharedSelfRestartOps is one instance per process and refuses a different data dir', () => {
  _resetSharedForTests();
  assert.equal(_sharedSelfRestartOpsInfo(), null, 'nothing is bound before the first call');

  const dirA = tmpDir('ctm-ss-shared-a-');
  const dirB = tmpDir('ctm-ss-shared-b-');
  const first = getSharedSelfRestartOps({ dataDir: dirA });
  assert.equal(getSharedSelfRestartOps({ dataDir: dirA }), first, 'the same object comes back');
  assert.deepEqual(_sharedSelfRestartOpsInfo(), { dataDir: dirA });

  // A second ledger in the same process would let that dir's grants escape the pool: refuse it loudly.
  assert.throws(() => getSharedSelfRestartOps({ dataDir: dirB }), /one pool ledger per process/);

  // The test-only reset is what lets a test start over on a fresh dir.
  _resetSharedForTests();
  assert.equal(_sharedSelfRestartOpsInfo(), null);
  const second = getSharedSelfRestartOps({ dataDir: dirB });
  assert.notEqual(second, first);
  assert.deepEqual(_sharedSelfRestartOpsInfo(), { dataDir: dirB });
  _resetSharedForTests();
});

test('the op path and the in-process lease share one ledger — concurrent grants both land', async () => {
  const bridge = freshBridge();
  const dir = tmpDir('ctm-ss-shared-concurrent-');
  _resetSharedForTests();
  // Spacing off, so the only thing under test is whether a concurrent read-modify-write loses a row.
  const shared = getSharedSelfRestartOps({
    dataDir: dir,
    now: () => 20_000_000,
    spacingMs: 0,
    probe: async () => ({ ok: true, url: '' }),
    listMachines: () => [],
  });
  // The op path (lib/hub-bridge-ops.js#registerHostOps) must reach the SAME instance, not a second one.
  registerHostOps(bridge, { dataDir: dir });
  assert.ok(bridge.listOps().includes('selfRestart.lease'), 'the op path registered the four ops');
  assert.equal(getSharedSelfRestartOps({ dataDir: dir }), shared, 'the op path did not build a second instance');

  // Both halves at once: this machine's own restart and a box's op-path ask.
  const [own, opReply] = await Promise.all([
    shared.localLease({ cause: 'fd_exhausted', machineId: 'hub-self' }),
    sendFrame(BOX_A, 'selfRestart.lease', { cause: 'fd_exhausted' }),
  ]);
  assert.equal(own.verdict, 'granted', JSON.stringify(own));
  assert.equal(opReply.ok, true, JSON.stringify(opReply));
  assert.equal(opReply.result.verdict, 'granted', JSON.stringify(opReply));

  const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'self-restart', 'pool-ledger.json'), 'utf8'));
  assert.equal(ledger.restarts.length, 2, `neither concurrent read-modify-write lost the other: ${JSON.stringify(ledger.restarts)}`);
  assert.deepEqual(ledger.restarts.map((row) => row.machineId).sort(), [BOX_A, 'hub-self']);
  _resetSharedForTests();
});

// =============================================================================================
// The pool cap is POOL-wide, hub launches included
// =============================================================================================
//
// The bug this reproduces: a hub has no upstream peer, so `askAgentLease` answers `local_fallback`
// and the launcher booked its own launches in its own 1/24 h file while members' launches were booked
// in the shared pool ledger — 3 members + 1 hub = 4 a day. `poolLease` (wired from the process
// singleton, `S._selfRestartOps.localAgentLease`, the ops instance THIS file owns) is the one ledger
// both halves now write through.
//
// Moved here from tests/self-restart-agent.test.js (reach cut — tools/test-reach-lint.js
// hubFilesOver25Pct): the assertions are unchanged; only the file hosting them moved, so the
// agent test no longer requires lib/hub-bridge-self-restart-op.js, whose lazy defaults reach
// packages/ctm/db.js → lib/regex-scan-bound.js (the file sitting exactly at the 25 % boundary).

const T0 = Date.parse('2026-11-23T00:00:00Z');
const KEY = 'testbox:fd_exhausted';

/** The incident record the judging runtime's sink hands in. */
function incident(over = {}) {
  return {
    id: 'inc-1',
    key: KEY,
    trigger: 'escalate:budget_exhausted',
    cause: 'fd_exhausted',
    openedAt: T0,
    evidenceId: 'ev-1',
    local: true,
    synthetic: false,
    ...over,
  };
}

/** The door's effects — fakes, so the real spawnOneOff never touches a session, git tree or branch. */
function fakeEffects(over = {}) {
  const calls = [];
  const effects = {
    prepareWorkspace: async (args) => {
      calls.push({ call: 'prepareWorkspace', args });
      const names = debuggerNames({ key: args.key, attempt: args.attempt });
      return { cwd: `/wt/${names.worktreeName}`, branch: args.branchName || names.branchName };
    },
    resolvePick: async () => {
      calls.push({ call: 'resolvePick' });
      return { agent: AGENT, lane: 'native', model: 'stored-model', routeId: '', source: 'default', argv: ['--model', 'stored-model'] };
    },
    createSession: async (args) => {
      calls.push({ call: 'createSession', args });
      return { sessionId: 'sess-debug-1', lane: args.pick && args.pick.lane, model: args.model };
    },
    ...over,
  };
  return { effects, calls };
}

function makeAgent(opts = {}) {
  const clock = { at: T0 };
  const spawns = [];
  const notices = [];
  const reported = [];
  const { effects, calls } = fakeEffects(opts.effects);
  const spawn = opts.spawnOneOff || (async (spec, deps) => {
    spawns.push({ spec, deps });
    return spawnOneOff(spec, deps);
  });
  const agent = createSelfRestartAgent({
    spawnOneOff: spawn,
    briefFor: opts.briefFor || briefFor,
    ledger: null,
    effects,
    localLedger: opts.localLedger,
    dataDir: opts.dataDir,
    askAgentLease: opts.askAgentLease ? async (args) => opts.askAgentLease(args) : undefined,
    poolLease: opts.poolLease || undefined,
    reportIncident: opts.reportIncident ? async (args) => { reported.push(args); return opts.reportIncident(args); } : undefined,
    flags: opts.flags,
    notifier: {
      launched: async (row) => notices.push({ event: 'launched', row }),
      ended: async (row) => notices.push({ event: 'ended', row }),
    },
    machine: {
      id: 'inst-1', name: 'testbox', role: 'primary', roleClass: 'box',
      platform: 'linux', node: process.version, build: 'abc1234', supervisor: 'launchd',
    },
    repoRoot: '/repo',
    baseRef: 'main',
    readEvidence: opts.readEvidence || (async () => ({ fd: { count: 12, limit: 256, pct: 0.05 } })),
    readState: opts.readState || (async () => ({ outcomes: [], restarts: [] })),
    landingJobFor: opts.landingJobFor,
    now: () => clock.at,
    log: () => {},
  });
  return { agent, spawns, notices, reported, calls, clock };
}

/** A hub whose `poolLease` is the REAL pool ledger, so the cap under test is the production store. */
function poolHub(dataDir) {
  const ops = createSelfRestartOps({ dataDir, selfInstanceId: () => 'hub-1', now: () => T0, log: () => {} });
  return { ops, poolLease: (args) => ops.localAgentLease(args) };
}

test('3 hand-offs from 3 boxes are granted, the 4th is pool_cap (one pool ledger)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-restart-pool-'));
  try {
    let localRecords = 0;
    const h = makeAgent({
      poolLease: poolHub(dir).poolLease,
      // A hub hand-off must not be charged to the hub's own 24 h file (only to the pool ledger).
      localLedger: { recent: async () => [], record: async () => { localRecords += 1; }, path: null },
    });
    const rows = [];
    // The SAME incident key from four different machines: the cap that must bite is the pool one, not
    // per-key (which is per machine+key, so four boxes could otherwise each have their own).
    for (let i = 1; i <= 4; i += 1) {
      rows.push(await h.agent.onIncident(incident({
        id: `inc-box-${i}`, key: KEY, local: true, where: 'hub', sourceMachineId: `box-${i}`,
      })));
    }

    assert.equal(h.spawns.length, 3, 'three hand-off launches, one per box');
    assert.deepStrictEqual(rows.slice(0, 3).map((r) => r.outcome), ['running', 'running', 'running']);
    assert.equal(rows[3].reason, 'pool_cap', 'the POOL cap refuses the 4th');
    assert.equal(rows[3].where, 'hub', 'the refusal is the hub\'s pool ledger');
    assert.equal(h.agent.snapshot().hub, true, 'holding the pool ledger reads as hub:true');

    // The proof is the ledger on disk: three rows, one per box, in the ONE shared pool ledger.
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'self-restart', 'pool-ledger.json'), 'utf8'));
    assert.equal(ledger.agents.length, 3);
    assert.deepStrictEqual(ledger.agents.map((r) => r.machineId).sort(), ['box-1', 'box-2', 'box-3']);
    assert.equal(localRecords, 0, 'a hub hand-off spends the pool ledger, never the hub\'s own 24 h file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the hub\'s OWN local incident after 3 box grants is pool_cap, not a 4th launch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-restart-pool-'));
  try {
    // `local_fallback` is exactly what a hub's `askAgentLease` answers with no upstream peer — the
    // shape that used to let the hub's own launch escape the pool cap.
    const h = makeAgent({
      poolLease: poolHub(dir).poolLease,
      askAgentLease: () => ({ verdict: 'local_fallback' }),
    });
    for (let i = 1; i <= 3; i += 1) {
      await h.agent.onIncident(incident({
        id: `inc-box-${i}`, key: KEY, local: true, where: 'hub', sourceMachineId: `box-${i}`,
      }));
    }
    assert.equal(h.spawns.length, 3, 'the three member launches are granted');

    // The hub's own incident: no `where`/`sourceMachineId`, a key of its own, an empty local 1/24 h file.
    const own = await h.agent.onIncident(incident({ id: 'inc-hub-own', key: 'hub-1:main_eof' }));
    assert.equal(own.reason, 'pool_cap', 'the hub\'s own launch shares the cap its members spend');
    assert.equal(own.where, 'local');
    assert.equal(h.spawns.length, 3, 'no fourth session: 3 + 1 a day is exactly the bug');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a local launch the local cap refuses never calls poolLease (no phantom pool row)', async () => {
  let poolCalls = 0;
  const h = makeAgent({
    // A local ledger that already holds one OTHER key: AGENT_LOCAL_DAILY_CAP is 1, so this refuses.
    localLedger: { recent: async () => [{ at: T0, key: 'other-key' }], record: async () => {}, path: null },
    poolLease: async () => { poolCalls += 1; return { verdict: 'granted' }; },
  });

  const row = await h.agent.onIncident(incident());

  assert.equal(row.reason, 'pool_cap');
  assert.equal(row.where, 'local', 'the local cap is what refused');
  assert.equal(poolCalls, 0, 'a refused launch must never book a pool row it did not spend');
  assert.equal(h.spawns.length, 0);
});

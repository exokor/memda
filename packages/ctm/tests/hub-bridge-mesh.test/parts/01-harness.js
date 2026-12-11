'use strict';
const S = require('../state');
const POP_POOL = 'popoolab23cde';
const WALL_T = 1_700_000_000_000;



/**
 * A fake pool/registry/link world. Every dep the mesh takes is a recorder over plain maps, so the
 * assertions read as "what did the mesh ask the link module and the catalog to do".
 */
function harness({ members = ['m-1', 'm-2'], trusts = {}, rows = {} } = {}) {
  const world = {
    members: [...members],
    admitted: [...members], // The runtime's admitted peers (the mesh's only iteration source)
    trusts: { ...trusts },
    rows: { ...rows },
    registry: new Map(), // the link module's own map: machineInstanceId -> link
    opened: [], // openLink calls (rows the mesh asked for)
    fetches: [], // fetchCatalog calls (ids)
    released: [], // ambient purpose releases (ids) — the mesh's ONLY teardown
    purposes: new Map(), // id -> held count (the link module's own bookkeeping)
    interval: null,
    intervalMs: 0,
    intervalUnrefed: false,
    cleared: 0,
  };

  function openLink(row) {
    const id = String(row && row.instanceId);
    world.opened.push(id);
    const existing = world.registry.get(id);
    if (existing && !existing.closed) return existing; // the real openLink reuses a live control link
    const link = { machineInstanceId: id, key: id, closed: false };
    world.registry.set(id, link);
    return link;
  }

  const deps = {
    selfInstanceId: () => 'self-1',
    admittedPeerIds: () => world.admitted.slice(),
    trustFor: (id) => world.trusts[id] || 'ask',
    machineRow: (id) => world.rows[id] || null,
    openLink,
    linkFor: (id) => world.registry.get(String(id)) || null,
    // The mesh HOLDS a purpose; the release is idempotent and NEVER closes the link.
    holdPurpose: (link) => {
      const id = String((link && link.machineInstanceId) || '');
      world.purposes.set(id, (world.purposes.get(id) || 0) + 1);
      let released = false;
      return () => {
        if (released) return false;
        released = true;
        world.purposes.set(id, Math.max(0, (world.purposes.get(id) || 0) - 1));
        world.released.push(id);
        return true;
      };
    },
    fetchCatalog: async (machineOrId) => {
      world.fetches.push(String((machineOrId && machineOrId.instanceId) || machineOrId));
      return { ok: true };
    },
    setIntervalFn: (fn, ms) => {
      world.interval = fn;
      world.intervalMs = ms;
      return { unref() { world.intervalUnrefed = true; } };
    },
    clearIntervalFn: () => { world.cleared += 1; },
    log: { warn() {} },
  };

  return { world, deps };
}

function reachableRow(instanceId) {
  return { instanceId, enabled: 1, health: 'reachable', url: `http://${instanceId}` };
}

function hubRoster(n, prefix = 'hub') {
  return Array.from({ length: n }, (_, i) => ({ instanceId: `${prefix}-${i}`, enabled: 1, health: 'reachable' }));
}

function sumLengths(plans, field) {
  return plans.reduce((total, plan) => total + plan[field].length, 0);
}

function planAll(members, coordinatorIds, admittedPeerIds) {
  return members.map((m) => S.population.planPopulation({ selfInstanceId: m.instanceId, members, coordinatorIds, admittedPeerIds }));
}

/** The owner-pinned assignment every case shares: a constant, never derived from a roster. */
function popAssignment(roots, revision = 1, poolId = POP_POOL) {
  return { poolId, authorityId: 'owner-pinned-authority', revision, coordinatorIds: [...roots] };
}

function popDigest(roots, revision = 1, poolId = POP_POOL) {
  return S.populationContract.assignmentDigest(popAssignment(roots, revision, poolId));
}

/**
 * A fleet of N in-process runtimes on ONE shared fake monotonic clock. Each node's `sendInterest`
 * routes straight into the TARGET runtime's `acceptInterest`, so a round's real shape — calls, the
 * constant body, admissions, ACKs — is exactly what the assertions read.
 */
function buildFleet(options = {}) {
  const {
    n = 3,
    roots = null,
    extraRoster = [],
    disabled = [],
    allowAmbient = true,
    roleEnabled = true,
    roleState = 'ready',
    pool = POP_POOL,
    assignmentPool = POP_POOL,
  } = options;
  const ids = Array.from({ length: n }, (_, i) => `box-${i}`);
  const coordinatorIds = roots || ids.slice(0, Math.min(2, n));
  const rows = new Map();
  const addRow = (id, enabled) => rows.set(id, { instanceId: id, enabled, url: `http://${id}:3560` });
  for (const id of ids) addRow(id, 1);
  for (const id of extraRoster) addRow(id, 1);
  for (const id of disabled) addRow(id, 0);

  const clock = { t: 100000 };
  const wall = { t: WALL_T };
  const sends = [];
  const nodes = new Map();

  for (const id of ids) {
    const state = {
      configMode: 'valid',
      revision: 1,
      roots: [...coordinatorIds],
      role: { enabled: roleEnabled, state: roleState },
      cleared: 0,
      unrefed: false,
      timer: null,
    };
    const runtime = S.populationRuntime.createPopulationRuntime({
      configuration: () => (state.configMode === 'valid'
        ? { configured: true, revision: state.revision, assignment: popAssignment(state.roots, state.revision, assignmentPool), updatedAt: WALL_T }
        : { configured: false, revision: 0, assignment: null, updatedAt: 0 }),
      selfInstanceId: () => id,
      poolId: () => pool,
      role: () => ({ configured: true, enabled: state.role.enabled, state: state.role.state, revision: 1 }),
      machineRow: (peerId) => rows.get(String(peerId)) || null,
      allowAmbient: () => allowAmbient,
      now: () => clock.t,
      wallNow: () => wall.t,
      sendInterest: async (targetId, body) => {
        sends.push({ from: id, to: String(targetId), body });
        const target = nodes.get(String(targetId));
        if (!target) return { ok: false, code: 'population_transport_failed' };
        return target.runtime.acceptInterest(id, body);
      },
      setIntervalFn: (fn, ms) => { state.timer = { fn, ms, unref() { state.unrefed = true; } }; return state.timer; },
      clearIntervalFn: () => { state.cleared += 1; },
    });
    nodes.set(id, { id, state, runtime });
  }

  const round = () => Promise.all(ids.map((id) => nodes.get(id).runtime.tick()));
  const admissions = () => ids.reduce((total, id) => total + nodes.get(id).runtime.snapshot().admittedCount, 0);
  return { ids, coordinatorIds, rows, sends, clock, wall, nodes, round, admissions };
}

/** A one-machine runtime whose sends are deferred by the test — the causal barrier for churn cases. */
function deferredRuntime() {
  const clock = { t: 500000 };
  const state = { revision: 1, roots: ['box-0', 'box-1'], sends: [], auto: false };
  const runtime = S.populationRuntime.createPopulationRuntime({
    configuration: () => ({ configured: true, revision: state.revision, assignment: popAssignment(state.roots, state.revision), updatedAt: WALL_T }),
    selfInstanceId: () => 'box-9',
    poolId: () => POP_POOL,
    role: () => ({ configured: true, enabled: true, state: 'ready', revision: 1 }),
    machineRow: (id) => ({ instanceId: String(id), enabled: 1, url: `http://${id}:3560` }),
    allowAmbient: () => true,
    now: () => clock.t,
    wallNow: () => WALL_T,
    sendInterest: async (targetId, body) => {
      const entry = { targetId: String(targetId), body, release: null };
      state.sends.push(entry);
      if (state.auto) return { ok: true, ack: { ok: true, v: 1, instanceId: entry.targetId, assignmentDigest: body.assignmentDigest, leaseMs: 90000 } };
      return new Promise((resolve) => { entry.release = resolve; });
    },
  });
  return { runtime, state, clock };
}

function ackBody(targetId, digest) {
  return { v: 1, assignmentDigest: digest, targetInstanceId: targetId };
}

function jsonResponse(payload, status = 200) {
  const state = { cancelled: 0 };
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    state,
    response: {
      status,
      ok: status === 200,
      body: {
        async *[Symbol.asyncIterator]() { yield Buffer.from(text, 'utf8'); },
        async cancel() { state.cancelled += 1; },
      },
    },
  };
}
exports.harness = harness;
exports.reachableRow = reachableRow;
exports.hubRoster = hubRoster;
exports.sumLengths = sumLengths;
exports.planAll = planAll;
exports.popAssignment = popAssignment;
exports.popDigest = popDigest;
exports.buildFleet = buildFleet;
exports.deferredRuntime = deferredRuntime;
exports.ackBody = ackBody;
exports.jsonResponse = jsonResponse;

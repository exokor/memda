'use strict';
const S = require('../state');
const pharness = require('../parts/01-harness');
const test = require('node:test');
const assert = require('node:assert/strict');
const POP_POOL = 'popoolab23cde';



// the trusted-pool mesh.
// the desired set is the ADMITTED peer set (`admittedPeerIds`) — NEVER the pool
// roster — gated by self, an enabled + reachable row and `trustFor(id) === 'always'`. Every
// desired member gets a CONTROL link (`openLink`), ONE `ambient` purpose hold, and exactly
// ONE `fetchCatalog` at ACQUISITION (never a keep-warm re-fetch on later passes).
// the mesh never force-closes a link: it releases only its own hold, so a live viewer or an
// in-flight catalog request keeps the socket.
// an untrusted pool ('ask') opens nothing — the per-session ask flow stays.
// flipping a member to 'always' links it on the next reconcile; flipping it back closes the
// link THIS module opened (and never one it did not).
// an unreachable member simply has no link — the 30 s tick IS the retry, so there is no
// per-member reconnect storm.
// No server, no socket, no db: the mesh is driven with injected deps and a captured fake interval.




S.mesh = require('../../../lib/hub-bridge-mesh');

test.after(() => {
  delete process.env.CTM_HUB_BRIDGE_MESH;
  S.mesh._resetForTests();
});

test('trust default always -> every enabled reachable member is linked and its catalog fetched once', async () => {
  const { world, deps } = pharness.harness({
    trusts: { 'm-1': 'always', 'm-2': 'always' },
    rows: { 'm-1': pharness.reachableRow('m-1'), 'm-2': pharness.reachableRow('m-2') },
  });
  S.mesh._resetForTests();
  S.mesh.configure(deps);

  const summary = await S.mesh.reconcile();
  assert.deepEqual(summary.linked.sort(), ['m-1', 'm-2']);
  assert.deepEqual(world.opened.sort(), ['m-1', 'm-2'], 'openLink ran for each desired member');
  assert.deepEqual(world.fetches.sort(), ['m-1', 'm-2'], 'and fetchCatalog once per linked member');
  assert.deepEqual(S.mesh.openedMachineIds(), ['m-1', 'm-2']);
  assert.deepEqual(world.released, [], 'nothing was released on a first pass');

  // a second pass is idempotent AND does NO catalog work — the initial fetch happens at
  // acquisition only, so there is no keep-warm full-list poll on the 30 s tick. The link stays open
  // because the mesh HOLDS it, not because something re-reads it.
  await S.mesh.reconcile();
  assert.deepEqual(world.opened.sort(), ['m-1', 'm-2'], 'no second link is created');
  assert.equal(world.registry.size, 2, 'exactly one link per member');
  assert.deepEqual(world.fetches.sort(), ['m-1', 'm-2'], 'no second catalog fetch: acquisition only');
  assert.deepEqual(world.released, [], 'the held members are never released while still desired');
});

test('trust ask -> no link at all; self is never a member', async () => {
  const { world, deps } = pharness.harness({
    trusts: { 'm-1': 'ask', 'm-2': 'never' },
    rows: { 'm-1': pharness.reachableRow('m-1'), 'm-2': pharness.reachableRow('m-2'), 'self-1': pharness.reachableRow('self-1') },
  });
  S.mesh._resetForTests();
  S.mesh.configure(deps);

  const summary = await S.mesh.reconcile();
  assert.deepEqual(summary.linked, []);
  assert.deepEqual(world.opened, [], 'an untrusted pool opens nothing');
  assert.deepEqual(world.fetches, []);
  assert.deepEqual(S.mesh.desiredMembers(), [], 'self is excluded even when it trusts itself');
});

test('a member flipped to always is linked on the next reconcile, and flipping it back releases the hold', async () => {
  const { world, deps } = pharness.harness({
    trusts: { 'm-1': 'ask', 'm-2': 'always' },
    rows: { 'm-1': pharness.reachableRow('m-1'), 'm-2': pharness.reachableRow('m-2') },
  });
  S.mesh._resetForTests();
  S.mesh.configure(deps);

  await S.mesh.reconcile();
  assert.deepEqual(world.opened, ['m-2'], 'only the trusted member is dialled');

  // 'ask' -> 'always' (what a PUT /api/hub-bridge/trust does)
  world.trusts['m-1'] = 'always';
  await S.mesh.reconcile();
  assert.deepEqual(world.opened, ['m-2', 'm-1'], 'the newly trusted member is linked on the next pass');
  assert.deepEqual(S.mesh.openedMachineIds(), ['m-1', 'm-2']);

  // 'always' -> 'ask': THIS module's hold goes away ("trust removed -> no ambient
  // interest"). The mesh never force-closes the link; the release arms the link module's own idle.
  world.trusts['m-1'] = 'ask';
  const summary = await S.mesh.reconcile();
  assert.deepEqual(summary.closed, ['m-1']);
  assert.deepEqual(world.released, ['m-1']);
  assert.equal(world.registry.get('m-1') && world.registry.get('m-1').closed, false, 'the link itself is not force-closed');
  assert.deepEqual(S.mesh.openedMachineIds(), ['m-2'], 'the still-trusted member keeps its link');
});

test('a member that is unreachable or disabled has no link, and no extra attempt before the next tick', async () => {
  const { world, deps } = pharness.harness({
    members: ['m-1', 'm-2', 'm-3'],
    trusts: { 'm-1': 'always', 'm-2': 'always', 'm-3': 'always' },
    rows: {
      'm-1': pharness.reachableRow('m-1'),
      'm-2': { instanceId: 'm-2', enabled: 1, health: 'unreachable', url: 'http://m-2' },
      'm-3': { instanceId: 'm-3', enabled: 0, health: 'reachable', url: 'http://m-3' },
    },
  });
  S.mesh._resetForTests();
  S.mesh.configure(deps);

  const summary = await S.mesh.reconcile();
  assert.deepEqual(summary.linked, ['m-1']);
  assert.deepEqual(world.opened, ['m-1'], 'a NAT-blocked or disabled member is never dialled');
  assert.deepEqual(world.fetches, ['m-1']);

  // Healing the member (the probe sweep flips its health) is what brings it in — nothing retries
  // between ticks.
  world.rows['m-2'] = pharness.reachableRow('m-2');
  await S.mesh.reconcile();
  assert.deepEqual(world.opened, ['m-1', 'm-2']);
});

test('a link this module did NOT open is never closed (its hold is released, not the socket)', async () => {
  const { world, deps } = pharness.harness({
    trusts: { 'm-1': 'ask' },
    rows: { 'm-1': pharness.reachableRow('m-1') },
  });
  S.mesh._resetForTests();
  S.mesh.configure(deps);
  // A viewer/catalog link opened by somebody else — the mesh must treat it as not its own.
  const foreign = { machineInstanceId: 'm-1', key: 'm-1', closed: false };
  world.registry.set('m-1', foreign);

  await S.mesh.reconcile();
  assert.deepEqual(world.opened, [], 'the mesh never dials an untrusted member');
  assert.deepEqual(world.released, [], 'and never releases anything it does not hold');
  assert.equal(world.registry.get('m-1'), foreign, 'the foreign link is untouched');
});

test('a trusted member whose link someone else opened is HELD, and a trust flip releases only our hold', async () => {
  const { world, deps } = pharness.harness({
    trusts: { 'm-1': 'always' },
    rows: { 'm-1': pharness.reachableRow('m-1') },
  });
  S.mesh._resetForTests();
  S.mesh.configure(deps);
  const foreign = { machineInstanceId: 'm-1', key: 'm-1', closed: false };
  world.registry.set('m-1', foreign);

  const first = await S.mesh.reconcile();
  assert.deepEqual(first.linked, ['m-1']);
  assert.deepEqual(world.opened, [], 'no second dial for a link that already exists');
  assert.deepEqual(world.fetches, ['m-1'], 'the initial catalog fetch happens over it');
  assert.deepEqual(S.mesh.openedMachineIds(), ['m-1'], 'the mesh holds an ambient purpose on it');
  assert.equal(world.purposes.get('m-1'), 1, 'exactly one ambient hold');

  world.trusts['m-1'] = 'ask';
  await S.mesh.reconcile();
  assert.deepEqual(world.released, ['m-1'], 'the mesh releases ONLY its own hold');
  assert.equal(world.purposes.get('m-1'), 0);
  assert.equal(world.registry.get('m-1').closed, false, 'the foreign link is never force-closed');
  assert.equal(world.registry.get('m-1'), foreign);
});

test('CTM_HUB_BRIDGE_MESH=0 -> start opens nothing; stop releases only the mesh\'s own holds', async () => {
  const { world, deps } = pharness.harness({
    trusts: { 'm-1': 'always' },
    rows: { 'm-1': pharness.reachableRow('m-1') },
  });
  S.mesh._resetForTests();
  S.mesh.configure(deps);

  process.env.CTM_HUB_BRIDGE_MESH = '0';
  try {
    assert.equal(S.mesh.isEnabled(), false);
    S.mesh.start();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(world.opened, [], 'a disabled mesh opens nothing');
    assert.equal(S.mesh.isRunning(), true, 'the tick is still armed (a flag flip takes effect next pass)');
  } finally {
    delete process.env.CTM_HUB_BRIDGE_MESH;
  }

  // Enabled again: start() is idempotent, so drive one pass directly.
  await S.mesh.reconcile();
  assert.deepEqual(world.opened, ['m-1']);
  assert.deepEqual(S.mesh.openedMachineIds(), ['m-1']);

  // A foreign link must survive stop().
  const foreign = { machineInstanceId: 'm-2', key: 'm-2', closed: false };
  world.registry.set('m-2', foreign);

  S.mesh.stop();
  assert.deepEqual(world.released, ['m-1'], 'stop() releases the mesh hold only');
  assert.equal(world.cleared, 1, 'and clears the interval');
  assert.equal(world.registry.get('m-1').closed, false, 'stop() never force-closes the socket');
  assert.equal(S.mesh.isRunning(), false);
  assert.equal(world.registry.get('m-2'), foreign, 'the foreign link is still there');
});

test('start reconciles immediately and schedules ONE unref\'d 30 s interval', async () => {
  const { world, deps } = pharness.harness({
    trusts: { 'm-1': 'always' },
    rows: { 'm-1': pharness.reachableRow('m-1') },
  });
  S.mesh._resetForTests();
  S.mesh.configure(deps);

  S.mesh.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(world.opened, ['m-1'], 'the boot pass does not wait a tick');
  assert.equal(S.mesh.isRunning(), true);
  assert.equal(world.intervalMs, 30000);
  assert.equal(world.intervalUnrefed, true, 'the interval never holds the process open');

  // The tick is the retry: a member that appeared since boot is linked by the tick alone.
  world.trusts['m-2'] = 'always';
  world.rows['m-2'] = pharness.reachableRow('m-2');
  world.members = ['m-1', 'm-2'];
  world.admitted = ['m-1', 'm-2']; // admission is the mesh's iteration source
  world.interval();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(world.opened, ['m-1', 'm-2']);

  S.mesh.start(); // idempotent: a second start() must not arm a second interval
  assert.equal(world.intervalMs, 30000);

  S.mesh.stop();
  assert.equal(world.cleared, 1);
});

// the mesh's
// ACTUAL fanout is the admitted set, never the pool roster — repeated passes add no catalog work
// and a lost interest releases only this module's own hold.

test('a pool roster with NO admitted peers opens nothing, at N=1/2/3/10/100', async () => {
  for (const n of [1, 2, 3, 10, 100]) {
    const members = Array.from({ length: n }, (_, i) => `m-${i}`);
    const rows = Object.fromEntries(members.map((id) => [id, pharness.reachableRow(id)]));
    const trusts = Object.fromEntries(members.map((id) => [id, 'always']));
    const { world, deps } = pharness.harness({ members, trusts, rows });
    deps.admittedPeerIds = () => []; // the fail-closed runtime: nobody renewed an interest
    S.mesh._resetForTests();
    S.mesh.configure(deps);

    await S.mesh.reconcile();
    await S.mesh.reconcile();
    assert.deepEqual(world.opened, [], `n=${n}: pairing alone grants no ambient link`);
    assert.deepEqual(world.fetches, [], `n=${n}: zero catalog fetches`);
    assert.deepEqual(S.mesh.openedMachineIds(), []);
  }
  S.mesh._resetForTests();
});

test('total mesh fanout is bounded by the admitted set, never by N (N=1/2/3/10/100)', async () => {
  for (const n of [1, 2, 3, 10, 100]) {
    const members = Array.from({ length: n }, (_, i) => `m-${i}`);
    const rows = Object.fromEntries(members.map((id) => [id, pharness.reachableRow(id)]));
    const trusts = Object.fromEntries(members.map((id) => [id, 'always']));
    // The runtime admits at most the two coordinators' interests — the protocol bound is 2, so the
    // mesh's links + fetches stay a SMALL CONSTANT even at N=100.
    const admitted = members.slice(0, Math.min(2, n));
    const { world, deps } = pharness.harness({ members, trusts, rows });
    deps.admittedPeerIds = () => admitted.slice();
    S.mesh._resetForTests();
    S.mesh.configure(deps);

    await S.mesh.reconcile();
    assert.equal(world.opened.length, admitted.length, `n=${n}: one dial per admitted peer`);
    assert.equal(world.fetches.length, admitted.length, `n=${n}: one initial catalog fetch per hold`);
    // Every later pass adds NOTHING: no dial, no full-list fetch.
    await S.mesh.reconcile();
    await S.mesh.reconcile();
    assert.equal(world.opened.length, admitted.length, `n=${n}: no keep-warm re-dial`);
    assert.equal(world.fetches.length, admitted.length, `n=${n}: no keep-warm catalog poll`);
  }
  S.mesh._resetForTests();
});

test('a replaced link releases the OLD hold and acquires a new one; the old link is never closed', async () => {
  const { world, deps } = pharness.harness({
    trusts: { 'm-1': 'always' },
    rows: { 'm-1': pharness.reachableRow('m-1') },
  });
  S.mesh._resetForTests();
  S.mesh.configure(deps);

  await S.mesh.reconcile();
  assert.equal(world.purposes.get('m-1'), 1);

  // The relay replaced the link (reconnect): the module publishes a NEW object for the same machine.
  const replacement = { machineInstanceId: 'm-1', key: 'm-1', closed: false };
  world.registry.set('m-1', replacement);
  await S.mesh.reconcile();
  assert.deepEqual(world.released, ['m-1'], 'the old hold is released');
  assert.equal(world.purposes.get('m-1'), 1, 'and exactly one new hold is taken on the replacement');
  assert.equal(world.fetches.length, 2, 'a new acquisition fetches the list once');
  assert.equal(replacement.closed, false);
});

// The planner is a PURE allocation/eligibility function with a
// FIXED protocol bound.
// Promoting every machine to hub must never multiply background population work (sub-quadratic,
// never N*(N-1)). The plan is what a node is ALLOWED to talk to — an
// eligibility list, not a live-connection promise and not an election. Ambient control links exist
// ONLY for an assigned coordinator and ONLY towards EXPLICITLY admitted peers, so the fleet-wide
// ceiling is 2*(N-1) and never N*(N-1); only the primary holds ONE replica edge, and only to an
// admitted standby. Work is counted, never timed — host load cannot change these verdicts.

S.population = require('../../../lib/fleet-population-policy');

// Every target array a plan carries. A refusal must leave ALL of them empty.
S.PLAN_TARGET_FIELDS = ['controlTargets', 'interestTargets', 'ownUploadTargets', 'replicaTargets', 'directoryTargets'];

test('ambient work is linear at N=1,2,3,10,100 — controls/interests <= 2(N-1), N-1 uploads, one replica edge', () => {
  for (const n of [1, 2, 3, 10, 100]) {
    const members = pharness.hubRoster(n);
    const ids = members.map((m) => m.instanceId);
    const coordinatorIds = [ids[0], ids[1] || ids[0]];
    // The full known roster admitted: the WORST case for admission-derived ambience (capacity).
    const plans = pharness.planAll(members, coordinatorIds, ids);
    for (const plan of plans) assert.equal(plan.ok, true, `N=${n}: every node plans`);
    assert.ok(pharness.sumLengths(plans, 'controlTargets') <= 2 * (n - 1), `N=${n}: at most 2(N-1) ambient control links`);
    assert.ok(pharness.sumLengths(plans, 'interestTargets') <= 2 * (n - 1), `N=${n}: at most 2(N-1) leaf interest renewals`);
    assert.equal(pharness.sumLengths(plans, 'ownUploadTargets'), n - 1, `N=${n}: exactly N minus 1 origin-upload legs`);
    assert.equal(pharness.sumLengths(plans, 'replicaTargets'), n >= 2 ? 1 : 0, `N=${n}: one shared full replica (none at N=1)`);
    assert.equal(plans.filter((p) => p.isPrimaryCoordinator).length, 1, `N=${n}: exactly one primary`);
    assert.equal(plans.filter((p) => p.isCoordinator).length, Math.min(2, n), `N=${n}: at most two roots, never N`);
    // The plan as a whole is O(N); a per-hub full-fleet fan-out would show up here as O(N^2).
    const legs = S.PLAN_TARGET_FIELDS.reduce((total, field) => total + pharness.sumLengths(plans, field), 0);
    assert.ok(legs <= 7 * (n - 1) + 1, `N=${n}: total planned legs stay O(N)`);
    // Every array is self-free and duplicate-free; the replica graph is exactly the single
    // primary -> admitted standby edge: one source, no cycle, no relay round.
    const edges = [];
    for (let i = 0; i < plans.length; i += 1) {
      for (const field of S.PLAN_TARGET_FIELDS) assert.ok(!plans[i][field].includes(ids[i]), `N=${n}: ${ids[i]}.${field} never names self`);
      assert.equal(new Set(plans[i].interestTargets).size, plans[i].interestTargets.length, `N=${n}: interests are duplicate-free`);
      for (const target of plans[i].replicaTargets) edges.push([ids[i], target]);
    }
    assert.deepEqual(edges, n >= 2 ? [[ids[0], ids[1]]] : [], `N=${n}: one replica source, and it is the primary`);
  }
});

test('absent admission means EMPTY, never "all members" — no consent row, no ambient target', () => {
  for (const n of [2, 100]) {
    const members = pharness.hubRoster(n);
    const ids = members.map((m) => m.instanceId);
    const coordinatorIds = [ids[0], ids[1]];
    const plan = S.population.planPopulation({ selfInstanceId: ids[0], members, coordinatorIds });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.controlTargets, [], `N=${n}: no consent row, so no ambient control link`);
    assert.deepEqual(plan.replicaTargets, [], `N=${n}: no consent row, so no replica target`);
    assert.deepEqual(plan.interestTargets, [ids[1]], `N=${n}: only the leaf's own constant-size renewal`);
    assert.deepEqual(plan.ownUploadTargets, [], 'the primary uploads nowhere else');
    const explicitEmpty = S.population.planPopulation({ selfInstanceId: ids[0], members, coordinatorIds, admittedPeerIds: [] });
    assert.deepEqual(explicitEmpty, plan, 'an explicit empty admission is the same statement as an absent one');
  }
  const leaf = S.population.planPopulation({ selfInstanceId: 'hub-7', members: pharness.hubRoster(8), coordinatorIds: ['hub-0', 'hub-1'] });
  assert.deepEqual(leaf.controlTargets, [], 'a non-coordinator holds no ambient control link');
  assert.deepEqual(leaf.ownUploadTargets, ['hub-0'], "the single upload leg is the leaf's own data, not consent to fan out");
  assert.equal(leaf.interestTargets.length, 2, 'constant size, at most two roots');
});

test('admission is the consent filter — unknown, disabled, unlisted and duplicate ids never become targets', () => {
  const members = [
    { instanceId: 'hub-0' },
    { instanceId: 'hub-1' },
    { instanceId: 'hub-2', enabled: 0 },
    { instanceId: 'hub-3' },
  ];
  const coordinatorIds = ['hub-0', 'hub-1'];
  // hub-2 is disabled; ghost-box / '' / ' ' are not in the roster; hub-1 is duplicated.
  const admittedPeerIds = ['hub-1', 'hub-2', 'ghost-box', '', '   ', 'hub-1'];
  const primary = S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds, admittedPeerIds });
  assert.deepEqual(primary.controlTargets, ['hub-1'], 'only the admitted, known, enabled other id');
  assert.deepEqual(primary.replicaTargets, ['hub-1'], 'the standby is admitted, so the one replica is live');

  const leaf = S.population.planPopulation({ selfInstanceId: 'hub-3', members, coordinatorIds, admittedPeerIds });
  assert.deepEqual(leaf.controlTargets, [], 'a non-coordinator holds no ambient control link');
  assert.deepEqual(leaf.replicaTargets, [], 'a non-coordinator never replicates');
  assert.deepEqual(leaf.interestTargets, ['hub-0', 'hub-1'], 'at most two renewals');
  assert.deepEqual(leaf.ownUploadTargets, ['hub-0'], 'exactly one upload target');

  // A stale/unlisted id in the ASSIGNMENT is still a refusal — the assignment itself is verified.
  const stale = S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds: ['hub-0', 'ghost-box'], admittedPeerIds });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'population_coordinator_unknown');
});

test('the one shared replica is primary -> admitted standby only (never another enabled hub)', () => {
  const members = pharness.hubRoster(5);
  const coordinatorIds = ['hub-0', 'hub-1'];
  const notAdmitted = S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds, admittedPeerIds: ['hub-0', 'hub-2'] });
  assert.deepEqual(notAdmitted.replicaTargets, [], 'an unadmitted standby is not a replica target');
  assert.deepEqual(notAdmitted.controlTargets, ['hub-2'], 'controls still follow admission, not role alone');

  const admitted = S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds, admittedPeerIds: ['hub-1', 'hub-2', 'hub-3'] });
  assert.deepEqual(admitted.replicaTargets, ['hub-1'], 'exactly ONE replica target — the standby, never the other enabled hubs');

  const standby = S.population.planPopulation({ selfInstanceId: 'hub-1', members, coordinatorIds, admittedPeerIds: ['hub-1', 'hub-2', 'hub-3'] });
  assert.equal(standby.isPrimaryCoordinator, false);
  assert.deepEqual(standby.replicaTargets, [], 'the standby never runs a second full round');
  assert.deepEqual(standby.ownUploadTargets, ['hub-0'], 'its own rows go to the primary once');

  const sole = S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds: ['hub-0'], admittedPeerIds: ['hub-1', 'hub-2'] });
  assert.deepEqual(sole.replicaTargets, [], 'one assigned root has no standby to replicate to');
});

test('normalization and assignment order are preserved — order IS the protocol, liveness never re-elects', () => {
  const members = [{ instanceId: 'a' }, { instanceId: ' b ' }, { instanceId: 'c', health: 'unreachable' }, { instanceId: 'a' }, { instanceId: '' }];
  const permuted = [[...members].reverse(), [members[3], members[0], members[2], members[1], members[4]]];
  const plans = permuted.map((list) => S.population.planPopulation({ selfInstanceId: 'a', members: list, coordinatorIds: ['a', 'a', ' b ', 'a'], admittedPeerIds: ['b', 'c'] }));
  for (const plan of plans) {
    assert.equal(plan.ok, true, 'a duplicate/whitespace assignment is normalised, not rejected');
    assert.deepEqual(plan.coordinatorIds, ['a', 'b'], 'assignment order preserved verbatim (primary, standby)');
    assert.deepEqual(plan.controlTargets, ['b', 'c'], 'health is a dispatch concern, never a planning filter');
    assert.deepEqual(plan.interestTargets, ['b'], 'every node interests only the OTHER roots');
    assert.deepEqual(plan.ownUploadTargets, [], 'self is the primary, so it uploads nowhere');
    assert.deepEqual(plan.replicaTargets, ['b'], 'the STANDBY only — never the whole admitted roster');
    assert.deepEqual(plan.directoryTargets, ['b']);
  }
  assert.deepEqual(plans[0], plans[1], 'permuting the roster changes nothing');

  const ordered = S.population.planPopulation({ selfInstanceId: 'hub-2', members: pharness.hubRoster(4), coordinatorIds: ['hub-3', 'hub-0'], admittedPeerIds: ['hub-0', 'hub-3'] });
  assert.deepEqual(ordered.coordinatorIds, ['hub-3', 'hub-0'], 'order is preserved, never sorted by id');
  assert.equal(ordered.isPrimaryCoordinator, false, 'the second assigned root is not the primary');
  assert.deepEqual(ordered.ownUploadTargets, ['hub-3'], 'a non-primary uploads to the configured primary');

  const offlineMembers = [
    { instanceId: 'hub-0' },
    { instanceId: 'hub-1' },
    { instanceId: 'hub-2', health: 'unreachable' },
    { instanceId: 'hub-3' },
  ];
  const offline = S.population.planPopulation({ selfInstanceId: 'hub-3', members: offlineMembers, coordinatorIds: ['hub-2', 'hub-1'], admittedPeerIds: ['hub-1', 'hub-2'] });
  assert.deepEqual(offline.coordinatorIds, ['hub-2', 'hub-1'], 'an unreachable assigned root keeps its role');
  assert.deepEqual(offline.interestTargets, ['hub-1', 'hub-2'], 'the directory still names the configured roots');
  assert.deepEqual(offline.controlTargets, []);
});

test('every refusal is total — no partial assignment and no target of any kind', () => {
  const members = pharness.hubRoster(3);
  const refusals = [
    ['population_assignment_required', S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds: [] })],
    ['population_coordinator_limit', S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds: ['hub-0', 'hub-1', 'hub-2'] })],
    ['population_coordinator_unknown', S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds: ['hub-0', 'ghost-box'] })],
    ['self_identity_required', S.population.planPopulation({ members, coordinatorIds: ['hub-0'] })],
  ];
  for (const [reason, plan] of refusals) {
    assert.equal(plan.ok, false, reason);
    assert.equal(plan.reason, reason);
    assert.equal(plan.isCoordinator, false);
    assert.equal(plan.isPrimaryCoordinator, false);
    assert.deepEqual(plan.coordinatorIds, [], `${reason}: no partial assignment`);
    for (const field of S.PLAN_TARGET_FIELDS) assert.deepEqual(plan[field], [], `${reason}: ${field} must be empty`);
  }
  assert.equal(S.population.planPopulation({ selfInstanceId: '   ', members, coordinatorIds: ['hub-0'] }).reason, 'self_identity_required');

  // An explicitly disabled OTHER row leaves the enabled roster, so an assignment naming it is
  // unknown — the fleet shows setup-required instead of silently electing somebody else.
  const withDisabled = members.map((m) => (m.instanceId === 'hub-1' ? { instanceId: 'hub-1', enabled: 0 } : m));
  const disabled = S.population.planPopulation({ selfInstanceId: 'hub-3', members: withDisabled, coordinatorIds: ['hub-1'], admittedPeerIds: ['hub-1'] });
  assert.equal(disabled.reason, 'population_coordinator_unknown');
  for (const field of S.PLAN_TARGET_FIELDS) assert.deepEqual(disabled[field], []);

  // Self is always a valid root: only OTHER disabled rows leave the roster.
  const disabledSelf = S.population.planPopulation({ selfInstanceId: 'hub-1', members: withDisabled, coordinatorIds: ['hub-1', 'hub-2'], admittedPeerIds: ['hub-0', 'hub-2', 'hub-3'] });
  assert.equal(disabledSelf.ok, true);
  assert.equal(disabledSelf.isPrimaryCoordinator, true);
  // Only the admitted ids that are actually in the enabled roster survive (hub-3 is not a member).
  assert.deepEqual(disabledSelf.controlTargets, ['hub-0', 'hub-2']);

  const selfAsSoleRoot = S.population.planPopulation({ selfInstanceId: 'hub-0', members: [{ instanceId: 'hub-0' }], coordinatorIds: ['hub-0'] });
  assert.equal(selfAsSoleRoot.isCoordinator, true);
  assert.deepEqual(S.PLAN_TARGET_FIELDS.map((f) => selfAsSoleRoot[f]), [[], [], [], [], []]);
});

test('the planner never mutates its inputs, validates argument types and exports the fixed bound', () => {
  const members = Object.freeze([Object.freeze({ instanceId: 'hub-1' }), Object.freeze({ instanceId: 'hub-0' })]);
  const coordinatorIds = Object.freeze(['hub-0', 'hub-1']);
  const admittedPeerIds = Object.freeze(['hub-1']);
  const plan = S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds, admittedPeerIds });
  assert.deepEqual([...coordinatorIds, ...admittedPeerIds], ['hub-0', 'hub-1', 'hub-1'], 'frozen inputs survive planning');
  assert.deepEqual(members.map((m) => m.instanceId), ['hub-1', 'hub-0']);
  for (const field of S.PLAN_TARGET_FIELDS) plan[field].push('junk');
  const again = S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds, admittedPeerIds });
  assert.deepEqual(S.PLAN_TARGET_FIELDS.map((f) => again[f]), [['hub-1'], ['hub-1'], [], ['hub-1'], ['hub-1']], 'the returned arrays are copies');
  assert.equal(S.population.MAX_POPULATION_COORDINATORS, 2);
  assert.equal(S.population.PLAN_REASONS.COORDINATOR_LIMIT, 'population_coordinator_limit');
  assert.throws(() => S.population.planPopulation({ selfInstanceId: 'hub-0', members: 'not-a-list', coordinatorIds: ['hub-0'] }), TypeError);
  assert.throws(() => S.population.planPopulation({ selfInstanceId: 'hub-0', members, coordinatorIds, admittedPeerIds: 'hub-1' }), TypeError,
    'a scalar admission list is a wiring bug, not "one peer"');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// the bounded population
// RUNTIME — the actual leaf interest/admission loop, driven
// on a FAKE monotonic clock with captured timers. Every assertion counts WORK (real sendInterest
// calls, encoded bytes, admissions, ACKs), never elapsed time, so host load cannot change a verdict
// and no case needs a sleep.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
S.populationRuntime = require('../../../lib/population-runtime');
S.populationContract = require('../../../lib/population-contract');
{ const __split_t = require('../../../lib/peer-traffic-accounting'); S.createPeerTrafficAccounting = __split_t.createPeerTrafficAccounting; }
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }




test.after(() => { S.populationRuntime._resetForTests(); });

test('N=1/2/3/10/100 sends at most 2(N-1) interests, admits 2(N-1) controls, and every non-root holds two ACKs', async () => {
  for (const n of [1, 2, 3, 10, 100]) {
    const fleet = pharness.buildFleet({ n });
    await fleet.round();
    assert.equal(fleet.sends.length, 2 * (n - 1), `N=${n}: exactly 2(N-1) interest sends`);
    assert.ok(fleet.sends.length <= 2 * (n - 1), `N=${n}: the protocol bound is never exceeded`);
    assert.equal(fleet.admissions(), 2 * (n - 1), `N=${n}: exactly 2(N-1) admitted controls`);
    for (const id of fleet.ids) {
      const snap = fleet.nodes.get(id).runtime.snapshot();
      const expectedAcks = fleet.coordinatorIds.includes(id) ? fleet.coordinatorIds.length - 1 : fleet.coordinatorIds.length;
      assert.equal(snap.acknowledgedTargets.length, expectedAcks, `N=${n}: ${id} holds ${expectedAcks} ACK(s)`);
      assert.equal(snap.admittedPeerIds.includes(id), false, `${id} is never its own admitted source`);
    }
    for (const send of fleet.sends) {
      assert.deepEqual(Object.keys(send.body).sort(), ['assignmentDigest', 'targetInstanceId', 'v'], 'the body is EXACTLY the constant');
      assert.equal(send.body.v, 1);
      assert.equal(send.body.targetInstanceId, send.to);
      assert.equal(send.body.assignmentDigest, pharness.popDigest(fleet.coordinatorIds));
      assert.ok(Buffer.byteLength(JSON.stringify(send.body), 'utf8') <= S.populationRuntime.REQUEST_MAX_BYTES);
    }
  }
});

test('N machines with DIVERGING self-roots and whole local rosters make zero contacts and zero admissions', async () => {
  const fleet = pharness.buildFleet({ n: 6 });
  for (const id of fleet.ids) fleet.nodes.get(id).state.roots = [id]; // each box is its own single root
  await fleet.round();
  assert.deepEqual(fleet.sends, [], 'no machine dials another just because its registry names it');
  assert.equal(fleet.admissions(), 0);
  for (const id of fleet.ids) {
    const snap = fleet.nodes.get(id).runtime.snapshot();
    assert.equal(snap.configured, true, 'the configuration itself is valid and settled');
    assert.equal(snap.admittedCount, 0);
    // A self-only root has NO remote ACK requirement, so an enabled known role satisfies this local
    // liveness fact vacuously — exactly like a legitimate N=1 standalone box. The local protocol cannot
    // detect pool-wide assignment divergence without a quorum, and it must not pretend to: no external
    // ACK required here is not proof of pool-wide coherence.
    assert.equal(snap.admissionReady, true, 'no external ACK required; this local liveness fact is not proof of pool-wide coherence');
  }
});

test('missing configuration, a wrong pool, allowAmbient false, or a disabled target makes zero ambient work', async () => {
  const missing = pharness.buildFleet({ n: 3 });
  for (const id of missing.ids) missing.nodes.get(id).state.configMode = 'missing';
  await missing.round();
  assert.deepEqual(missing.sends, [], 'unconfigured is setup-required, never a trust-all fallback');
  assert.equal(missing.admissions(), 0);

  const wrongPool = pharness.buildFleet({ n: 3, pool: 'anotherpool11', assignmentPool: POP_POOL });
  await wrongPool.round();
  assert.deepEqual(wrongPool.sends, [], 'a pool this machine does not actually hold does no population work');

  const dev = pharness.buildFleet({ n: 3, allowAmbient: false });
  await dev.round();
  assert.deepEqual(dev.sends, [], 'a dev/copied box is ambient-silent');

  const disabledRoot = pharness.buildFleet({ n: 3, extraRoster: ['box-x'], disabled: ['box-1'] });
  const results = await disabledRoot.round();
  assert.deepEqual(disabledRoot.sends.map((s) => s.to).sort(), ['box-0', 'box-0'], 'only the enabled pinned root is dialled');
  assert.equal(disabledRoot.sends.some((s) => s.to === 'box-x'), false, 'a roster row is never a replacement target');
  const codes = results.flatMap((round) => round.results.map((entry) => entry.code));
  assert.ok(codes.includes('population_target_invalid'), 'the skipped target is reported by name');

  // An unconfigured ROLE, or a box whose ACTUAL pool is not the assignment's, admits nobody either.
  const noRole = pharness.buildFleet({ n: 3, roleEnabled: false, roleState: 'unconfigured' });
  const roleRefusal = noRole.nodes.get('box-0').runtime.acceptInterest('box-2', pharness.ackBody('box-0', pharness.popDigest(noRole.coordinatorIds)));
  assert.equal(roleRefusal.code, 'population_role_unavailable');
  assert.equal(noRole.nodes.get('box-0').runtime.snapshot().admittedCount, 0);

  const foreignPool = pharness.buildFleet({ n: 3, pool: 'anotherpool11', assignmentPool: POP_POOL });
  const poolRefusal = foreignPool.nodes.get('box-0').runtime.acceptInterest('box-2', pharness.ackBody('box-0', pharness.popDigest(foreignPool.coordinatorIds)));
  assert.equal(poolRefusal.code, 'population_setup_required');
  assert.equal(foreignPool.nodes.get('box-0').runtime.snapshot().admittedCount, 0);
});

test('a coordinator refuses unknown, disabled, self, malformed, mismatched and replayed interests — the map never moves', () => {
  const fleet = pharness.buildFleet({ n: 3, extraRoster: ['box-x'] });
  const coordinator = fleet.nodes.get('box-0').runtime;
  const digest = pharness.popDigest(fleet.coordinatorIds);
  const body = pharness.ackBody('box-0', digest);
  assert.deepEqual(coordinator.admittedPeerIds(), []);

  // The SOURCE id arrives from the auth context: only a bounded, whitespace-free id is even looked at.
  assert.equal(coordinator.acceptInterest('', body).code, 'population_source_invalid');
  assert.equal(coordinator.acceptInterest(' box-2 ', body).code, 'population_source_invalid');
  assert.equal(coordinator.acceptInterest('x'.repeat(161), body).code, 'population_source_invalid');
  // …an unknown sender is never enrolled, and neither is a registered-but-disabled one.
  assert.equal(coordinator.acceptInterest('box-ghost', body).code, 'population_source_unknown');
  const withDisabled = pharness.buildFleet({ n: 3, disabled: ['box-2'] });
  assert.equal(withDisabled.nodes.get('box-0').runtime.acceptInterest('box-2', body).code, 'population_source_unknown');
  // …and this box is never its own source.
  assert.equal(coordinator.acceptInterest('box-0', body).code, 'population_source_self');
  // The body is checked on its ORIGINAL values, value by value.
  assert.equal(coordinator.acceptInterest('box-2', null).code, 'population_interest_invalid');
  assert.equal(coordinator.acceptInterest('box-2', { ...body, actor: 'box-2' }).code, 'population_interest_invalid');
  assert.equal(coordinator.acceptInterest('box-2', { v: '1', assignmentDigest: digest, targetInstanceId: 'box-0' }).code, 'population_interest_invalid');
  assert.equal(coordinator.acceptInterest('box-2', pharness.ackBody('box-1', digest)).code, 'population_interest_invalid');
  assert.equal(coordinator.acceptInterest('box-2', pharness.ackBody('box-0', 'b'.repeat(64))).code, 'population_assignment_mismatch');
  assert.deepEqual(coordinator.admittedPeerIds(), [], 'not one refusal moved the admission map');

  const admitted = coordinator.acceptInterest('box-2', body);
  assert.deepEqual(admitted, {
    ok: true,
    ack: { ok: true, v: 1, instanceId: 'box-0', assignmentDigest: digest, leaseMs: 90000 },
  });
  assert.deepEqual(coordinator.admittedPeerIds(), ['box-2']);
  assert.equal(coordinator.acceptInterest('box-2', body).ok, true, 'a renewal replaces the same peer');
  assert.deepEqual(coordinator.admittedPeerIds(), ['box-2'], 'and adds no second entry');

  // A REPLAY after the assignment moved carries the old digest: refused, and the stale admission goes.
  fleet.nodes.get('box-0').state.revision = 2;
  assert.equal(coordinator.acceptInterest('box-2', body).code, 'population_assignment_mismatch');
  assert.deepEqual(coordinator.admittedPeerIds(), [], 'a stale digest admission is pruned, never renewed');
});

test('the 90 s lease runs on MONOTONIC time, and a draining or disabled role admits nobody', () => {
  const fleet = pharness.buildFleet({ n: 3 });
  const node = fleet.nodes.get('box-0');
  const digest = pharness.popDigest(fleet.coordinatorIds);
  const body = pharness.ackBody('box-0', digest);

  assert.equal(node.runtime.acceptInterest('box-2', body).ok, true);
  assert.deepEqual(node.runtime.admittedPeerIds(), ['box-2']);
  fleet.clock.t += 89999;
  assert.deepEqual(node.runtime.admittedPeerIds(), ['box-2'], 'still inside the constant lease');
  fleet.clock.t += 2;
  assert.deepEqual(node.runtime.admittedPeerIds(), [], 'the lease expired on the monotonic clock');

  assert.equal(node.runtime.acceptInterest('box-2', body).ok, true);
  node.state.role = { enabled: true, state: 'draining' };
  assert.equal(node.runtime.acceptInterest('box-2', body).code, 'population_role_unavailable');
  assert.deepEqual(node.runtime.admittedPeerIds(), [], 'a draining coordinator drops its admitted set');
  node.state.role = { enabled: false, state: 'ready' };
  assert.equal(node.runtime.acceptInterest('box-2', body).code, 'population_role_unavailable');
  node.state.role = { enabled: true, state: 'box' };
  assert.equal(node.runtime.acceptInterest('box-2', body).code, 'population_role_unavailable');
});

test('a wall-clock jump can neither prolong nor shorten a lease (only the monotonic clock is read)', () => {
  const fleet = pharness.buildFleet({ n: 3 });
  const coordinator = fleet.nodes.get('box-0').runtime;
  const digest = pharness.popDigest(fleet.coordinatorIds);
  assert.equal(coordinator.acceptInterest('box-2', pharness.ackBody('box-0', digest)).ok, true);

  fleet.wall.t += 365 * 24 * 3600 * 1000;
  assert.deepEqual(coordinator.admittedPeerIds(), ['box-2'], 'a year forward on the wall clock changes nothing');
  fleet.wall.t -= 2 * 365 * 24 * 3600 * 1000;
  assert.deepEqual(coordinator.admittedPeerIds(), ['box-2'], 'nor a jump backwards');
  fleet.clock.t += 90001;
  assert.deepEqual(coordinator.admittedPeerIds(), [], 'the monotonic clock is what expires the lease');
});

test('configuration churn cannot buy an extra round, contact a third target, or adopt the late ACK', async () => {
  const { runtime, state, clock } = pharness.deferredRuntime();
  const first = runtime.tick();
  await S.waitFor(() => state.sends.length === 1, { label: 'the first interest is in flight' });
  const firstDigest = state.sends[0].body.assignmentDigest;

  // The owner edits the assignment WHILE the round is in flight.
  state.revision = 2;
  state.sends[0].release({ ok: true, ack: { ok: true, v: 1, instanceId: 'box-0', assignmentDigest: firstDigest, leaseMs: 90000 } });
  const round = await first;
  assert.equal(state.sends.length, 1, 'the remainder of the round aborts — no third, replacement target');
  // TWO rows, and each says what really happened to THAT target: box-0 WAS dialled and its ACK
  // arrived after the edit, so it was discarded; box-1 is the next pinned target the abort happened
  // BEFORE, so it was never contacted (proved by the send count above). One row per pinned target —
  // never a silent second call, and never a row for a target the round did not pin.
  assert.deepEqual(round.results.map((entry) => [entry.targetId, entry.code]), [
    ['box-0', 'population_configuration_changed'],
    ['box-1', 'population_configuration_changed'],
  ]);
  assert.deepEqual(state.sends.map((entry) => entry.targetId), ['box-0'], 'only box-0 was dialled');
  assert.deepEqual(runtime.snapshot().acknowledgedTargets, [], 'a late ACK for the OLD configuration is discarded');

  clock.t += 29999;
  assert.equal((await runtime.tick()).declined, 'rate_limited', 'the edit did not reset the 30 s round budget');
  clock.t += 1;
  state.auto = true;
  const next = await runtime.tick();
  assert.deepEqual(next.results.map((entry) => entry.code), ['ok', 'ok']);
  assert.equal(state.sends.length, 3, 'the new round dials exactly the two pinned roots');
  assert.deepEqual([...new Set(state.sends.map((entry) => entry.targetId))].sort(), ['box-0', 'box-1']);
  assert.deepEqual(runtime.snapshot().acknowledgedTargets, ['box-0', 'box-1'], 'the CURRENT ACKs are retained, bounded at two');
});

test('concurrent ticks JOIN one round (single-flight) rather than starting a second', async () => {
  const { runtime, state } = pharness.deferredRuntime();
  const p1 = runtime.tick();
  const p2 = runtime.tick();
  assert.equal(p1, p2, 'the second caller joins the in-flight round');
  await S.waitFor(() => state.sends.length === 1, { label: 'the round started' });
  state.auto = true;
  state.sends[0].release({ ok: false, code: 'population_transport_failed' });
  const result = await p1;
  assert.equal(state.sends.length, 2, 'exactly the two pinned targets, once each — never a second round');
  assert.deepEqual(result.results.map((entry) => entry.code), ['population_transport_failed', 'ok']);
  assert.equal((await p2).roundStartedAt, result.roundStartedAt);
});

test('a missing target is skipped by name and no roster row is ever substituted for it', async () => {
  const fleet = pharness.buildFleet({ n: 2, roots: ['box-0', 'ghost-box'], extraRoster: ['box-extra'] });
  const results = await fleet.round();
  assert.deepEqual(fleet.sends.map((send) => send.to), ['box-0'], 'only the pinned, registered root is dialled');
  assert.equal(fleet.sends.some((send) => send.to === 'box-extra'), false);
  const codes = results.flatMap((round) => round.results.map((entry) => entry.code));
  assert.equal(codes.includes('population_target_invalid'), true, 'the skipped target is named');
  assert.equal(codes.includes('ok'), true, 'and the registered pinned root still got its interest');
  assert.equal(new Set(fleet.sends.map((send) => send.to)).size, 1, 'no other machine was dialled');
});

test('an unready machine does ZERO ambient work and does not consume the round budget', async () => {
  const fleet = pharness.buildFleet({ n: 3 });
  for (const id of fleet.ids) fleet.nodes.get(id).state.configMode = 'missing';
  for (const id of fleet.ids) fleet.nodes.get(id).runtime.start();
  await Promise.resolve();
  assert.deepEqual(fleet.sends, [], 'the immediate boot round is a no-op before the cache is loaded');
  for (const id of fleet.ids) fleet.nodes.get(id).runtime.stop();

  for (const id of fleet.ids) fleet.nodes.get(id).state.configMode = 'valid';
  await fleet.round();
  assert.equal(fleet.sends.length, 4, 'the next round is real — the boot attempt bought no delay');
});

test('stop clears timers/admissions/ACKs but never the rate budget; start is idempotent and unref\'d', async () => {
  const fleet = pharness.buildFleet({ n: 3 });
  const node = fleet.nodes.get('box-2');
  await node.runtime.tick();
  assert.equal(node.runtime.snapshot().acknowledgedTargets.length, 2);
  assert.equal(node.runtime.isRunning(), false);

  node.runtime.start();
  assert.equal(node.runtime.isRunning(), true);
  assert.equal(node.state.timer.ms, S.populationRuntime.ROUND_INTERVAL_MS);
  assert.equal(node.state.unrefed, true, 'the interval never holds the process open');
  const armed = node.state.timer;
  node.runtime.start();
  assert.equal(node.state.timer, armed, 'a second start() arms no second timer');

  node.runtime.stop();
  assert.equal(node.runtime.isRunning(), false);
  assert.equal(node.state.cleared, 1, 'the interval is cleared');
  assert.deepEqual(node.runtime.snapshot().acknowledgedTargets, [], 'the ACKs are dropped');
  assert.deepEqual(node.runtime.admittedPeerIds(), []);

  assert.equal((await node.runtime.tick()).declined, 'rate_limited', 'the round budget SURVIVED the stop');
  node.runtime.start();
  assert.equal((await node.runtime.tick()).declined, 'rate_limited', 'nor does a start() reset it');
  node.runtime.stop();
});

test('stop cancels the round in flight — no new target, no late ACK refill, no budget refund', async () => {
  const { runtime, state, clock } = pharness.deferredRuntime();
  const first = runtime.tick();
  await S.waitFor(() => state.sends.length === 1, { label: 'the first interest is in flight' });
  const inFlight = state.sends[0];

  runtime.stop(); // the box is shutting down while box-0's answer is still on the wire
  inFlight.release({
    ok: true,
    ack: { ok: true, v: 1, instanceId: 'box-0', assignmentDigest: inFlight.body.assignmentDigest, leaseMs: 90000 },
  });
  const round = await first;
  assert.deepEqual(round.results.map((entry) => [entry.targetId, entry.code]), [['box-0', 'population_cancelled']]);
  assert.equal(state.sends.length, 1, 'the cancelled round dialled no second target');
  const snapshot = runtime.snapshot();
  assert.deepEqual(snapshot.acknowledgedTargets, [], 'the answer that arrived after stop() was NOT adopted');
  assert.equal(snapshot.admissionReady, false);

  // A restart neither adopts the old flight nor refunds the round budget.
  state.auto = true;
  clock.t += 29999;
  runtime.start();
  assert.equal((await runtime.tick()).declined, 'rate_limited', 'start() bought no new budget');
  assert.equal(state.sends.length, 1, 'and it did not re-dial on the old round');
  runtime.stop();
});

test('an acknowledgement expires on the MONOTONIC clock and disappears with its target', async () => {
  const fleet = pharness.buildFleet({ n: 3 });
  const leaf = fleet.nodes.get('box-2'); // a non-root: its two ACKs are the observation we track
  await leaf.runtime.tick();
  assert.deepEqual(leaf.runtime.snapshot().acknowledgedTargets, ['box-0', 'box-1']);
  fleet.clock.t += 89999;
  assert.deepEqual(leaf.runtime.snapshot().acknowledgedTargets, ['box-0', 'box-1'], 'still inside the granted lease');
  fleet.clock.t += 2;
  assert.deepEqual(leaf.runtime.snapshot().acknowledgedTargets, [], 'a root that never renews cannot stay acknowledged');
  assert.equal(leaf.runtime.snapshot().admissionReady, false);

  // A target that is DISABLED stops being an acknowledgement at once — and so does a missing row.
  const fleet2 = pharness.buildFleet({ n: 3 });
  const leaf2 = fleet2.nodes.get('box-2');
  await leaf2.runtime.tick();
  assert.deepEqual(leaf2.runtime.snapshot().acknowledgedTargets, ['box-0', 'box-1']);
  fleet2.rows.set('box-1', { instanceId: 'box-1', enabled: 0, url: 'http://box-1:3560' });
  assert.deepEqual(leaf2.runtime.snapshot().acknowledgedTargets, ['box-0'], 'a disabled target is not acknowledged');
  fleet2.rows.delete('box-0');
  assert.deepEqual(leaf2.runtime.snapshot().acknowledgedTargets, [], 'nor is a missing one');
});

test('an ACK\'s 90 s lease is anchored at the REQUEST, so a slow answer cannot extend it', async () => {
  const { runtime, state, clock } = pharness.deferredRuntime();
  state.roots = ['box-0']; // one pinned root: one send, one ACK to reason about
  const startedAt = clock.t;
  const first = runtime.tick();
  await S.waitFor(() => state.sends.length === 1, { label: 'the interest is in flight' });
  const inFlight = state.sends[0];

  clock.t += 10000; // the root answers 10 s late — still inside the 15 s response bound
  inFlight.release({
    ok: true,
    ack: { ok: true, v: 1, instanceId: 'box-0', assignmentDigest: inFlight.body.assignmentDigest, leaseMs: 90000 },
  });
  const round = await first;
  assert.deepEqual(round.results.map((entry) => entry.code), ['ok']);
  const snap = runtime.snapshot();
  assert.deepEqual(snap.acknowledgedTargets, ['box-0']);
  assert.equal(snap.acknowledgements[0].expiresAt, startedAt + 90000,
    'the lease is start + 90 s, never arrival + 90 s');

  clock.t = startedAt + 89999;
  assert.deepEqual(runtime.snapshot().acknowledgedTargets, ['box-0'], 'live right up to the start-anchored expiry');
  clock.t = startedAt + 90000;
  assert.deepEqual(runtime.snapshot().acknowledgedTargets, [], 'and gone exactly at it');
});

test('an ACK that arrives after its 90 s lifetime is refused by name, never adopted', async () => {
  const { runtime, state, clock } = pharness.deferredRuntime();
  state.roots = ['box-0'];
  const first = runtime.tick();
  await S.waitFor(() => state.sends.length === 1, { label: 'the interest is in flight' });
  const inFlight = state.sends[0];

  clock.t += 90000; // the answer only turns up at the lease boundary
  inFlight.release({
    ok: true,
    ack: { ok: true, v: 1, instanceId: 'box-0', assignmentDigest: inFlight.body.assignmentDigest, leaseMs: 90000 },
  });
  const round = await first;
  assert.deepEqual(round.results.map((entry) => [entry.targetId, entry.code]), [['box-0', 'population_ack_expired']]);
  const snap = runtime.snapshot();
  assert.deepEqual(snap.acknowledgedTargets, []);
  assert.equal(snap.admissionReady, false, 'a lifetime-expired answer never makes this machine ready');
});

test('only promoting/ready/degraded coordinate — every other role state fails closed', () => {
  for (const state of ['promoting', 'ready', 'degraded']) {
    const fleet = pharness.buildFleet({ n: 3, roleState: state });
    assert.equal(
      fleet.nodes.get('box-0').runtime.acceptInterest('box-2', pharness.ackBody('box-0', pharness.popDigest(fleet.coordinatorIds))).ok,
      true,
      `${state} coordinates`,
    );
  }
  for (const state of ['draining', 'box', 'failed', 'unconfigured', '', 'coordinating-someday']) {
    const fleet = pharness.buildFleet({ n: 3, roleState: state });
    const node = fleet.nodes.get('box-0');
    assert.equal(
      node.runtime.acceptInterest('box-2', pharness.ackBody('box-0', pharness.popDigest(fleet.coordinatorIds))).code,
      'population_role_unavailable',
      `${state} must not coordinate (an unknown state is not a coordinating state)`,
    );
    assert.equal(node.runtime.snapshot().admittedCount, 0);
    assert.equal(node.runtime.snapshot().coordinator, false);
  }
});

test('admissionReady needs a CURRENT ACK from every root and never labels an unreachable root ready', async () => {
  const fleet = pharness.buildFleet({ n: 3 });
  const leaf = fleet.nodes.get('box-2');
  assert.equal(leaf.runtime.snapshot().admissionReady, false, 'nothing is ready before a round');
  await leaf.runtime.tick();
  assert.equal(leaf.runtime.snapshot().admissionReady, true, 'a leaf holding both root ACKs is admission-ready');

  // One root is simply not there: the survivor is never reported ready on its behalf.
  const fleet2 = pharness.buildFleet({ n: 3 });
  const leaf2 = fleet2.nodes.get('box-2');
  fleet2.rows.delete('box-1');
  await leaf2.runtime.tick();
  const partial = leaf2.runtime.snapshot();
  assert.deepEqual(partial.acknowledgedTargets, ['box-0']);
  assert.equal(partial.admissionReady, false, 'a root with no current ACK is never ready');
  assert.equal(partial.configured, true, 'configuration is still valid — readiness is the narrower fact');

  // A COORDINATOR also needs its own role to allow coordinating.
  const fleet3 = pharness.buildFleet({ n: 3 });
  const coordinator = fleet3.nodes.get('box-0');
  await coordinator.runtime.tick();
  assert.deepEqual(coordinator.runtime.snapshot().acknowledgedTargets, ['box-1']);
  assert.equal(coordinator.runtime.snapshot().admissionReady, true, 'a ready coordinator holding its peer ACK');
  coordinator.state.role = { enabled: true, state: 'draining' };
  const draining = coordinator.runtime.snapshot();
  assert.deepEqual(draining.acknowledgedTargets, ['box-1'], 'the ACK is unrelated to the role');
  assert.equal(draining.admissionReady, false, 'a draining coordinator is not admission-ready');
  assert.equal(draining.coordinator, false);
});

test('snapshot hands out copies, the fixed limits, and nothing that looks like a URL or a secret', async () => {
  const fleet = pharness.buildFleet({ n: 3 });
  await fleet.round();
  const runtime = fleet.nodes.get('box-2').runtime;
  const first = runtime.snapshot();
  // `configured` is configuration only; `admissionReady` is the narrower, verified fact — this leaf
  // holds a live ACK from both of its roots, and it is not itself a coordinator.
  assert.equal(first.configured, true);
  assert.equal(first.admissionReady, true);
  assert.equal(first.coordinator, false);
  assert.deepEqual(first.acknowledgements.map((row) => row.instanceId), ['box-0', 'box-1']);
  assert.equal(typeof first.acknowledgements[0].expiresAt, 'number', 'the lease expiry is carried (monotonic)');
  assert.equal(first.acknowledgements[0].leaseMs, 90000);
  assert.equal(first.limits.roundIntervalMs, 30000);
  assert.equal(first.limits.leaseMs, 90000);
  assert.equal(first.limits.maxTargets, 2);
  assert.equal(first.limits.requestMaxBytes, 1024);
  assert.equal(first.limits.responseMaxBytes, 4096);
  assert.equal(first.limits.transportDeadlineMs, 15000);

  first.roots.push('junk');
  first.admittedPeerIds.push('junk');
  first.acknowledgedTargets.push('junk');
  first.acknowledgements[0].expiresAt = 1;
  first.lastAttempts.push({ targetId: 'junk' });
  first.limits.leaseMs = 1;

  const second = runtime.snapshot();
  assert.deepEqual(second.roots, fleet.coordinatorIds);
  assert.deepEqual(second.admittedPeerIds, []);
  assert.deepEqual(second.acknowledgedTargets, ['box-0', 'box-1']);
  assert.notEqual(second.acknowledgements[0].expiresAt, 1, 'an acknowledgement copy is a fresh object');
  assert.equal(second.lastAttempts.length, 2, 'the two real attempts, still two');
  assert.equal(second.limits.leaseMs, 90000);
  const text = JSON.stringify(second);
  assert.equal(text.includes('http://'), false, 'no URL is ever published');
  assert.equal(text.includes(POP_POOL), false, 'no pool identity is published either');
});
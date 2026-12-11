'use strict';

// @test-inputs: ../lib/auto-main-machine.js ../lib/auto-main-machine-flag.js ../lib/api/machine-pool.js ../lib/api/hub-role.js ../server/init/13.js ../lib/api/machine-pool/

// The AUTOMATIC MAIN MACHINE, unit tier.
//
// Everything here is driven through the REAL module with INJECTED fakes: no network, no DB, no
// filesystem, no clock. The two owner facades the module writes through are fakes that RECORD their
// calls, so "no write happened" is provable rather than inferred, and `validateAssignment` is the REAL
// lib/population-contract.js validator — the point is that the assignment this module builds is the
// one the strict contract accepts, not one its own test agreed with.
//
// The flag is the ONE process.env read: it is set/cleared per test (never at module top level) and
// `autoMainMachineEnabled()` reads `process.env` at CALL time, so the toggle is live.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const autoMainMachine = require('../lib/auto-main-machine');
const { validateAssignment } = require('../lib/population-contract');

const SELF = 'self-11111111';
const OTHER = 'box-22222222';

/** The owner context a real owner request produces (lib/api/hub-role.js#ownerContextFor shape). */
function ownerCtx(overrides = {}) {
  return { isOwner: true, principalId: 'owner-1', ...overrides };
}

/**
 * A recorded fake of the population facade. `writes` is the call log: the whole point of several
 * cases below is that it stays EMPTY, so every field is a real array a test can assert on.
 */
function fakePopulation({ configured = null, poolId = 'pool-1', self = SELF, writeError = null } = {}) {
  const writes = [];
  return {
    writes,
    selfInstanceId: () => self,
    activePoolId: () => poolId,
    currentPopulationConfiguration: () => (configured || { configured: false, assignment: null, revision: 0 }),
    validateAssignment,
    setPopulationConfiguration: async (input, ctx) => {
      writes.push({ input, ctx });
      if (writeError) throw writeError;
      return { ok: true, revision: 1, assignment: input.assignment };
    },
  };
}

/**
 * A recorded fake of the hub-role facade. `rows` holds the CURRENT responsibility rows, so an
 * "already assigned" case leaves them untouched and the test can prove they did not move.
 */
function fakeHubRole({ rows = {}, failWith = {} } = {}) {
  const writes = [];
  return {
    writes,
    rows,
    setMachineResponsibility: async (input, ctx) => {
      writes.push({ input, ctx });
      const failure = failWith[input.name];
      if (failure) throw failure;
      rows[input.name] = { assigneeInstanceId: input.assigneeInstanceId };
      return { ok: true, responsibility: rows[input.name] };
    },
  };
}

/** The forwarded-call log: the module must call the shared helper ONCE per non-self member, in order. */
function fakeForward({ results = {} } = {}) {
  const calls = [];
  return {
    calls,
    fn: async (instanceId, routeName, body) => {
      calls.push({ instanceId, routeName, body });
      const override = results[instanceId];
      if (override) return override;
      return { ok: true, status: 200, payload: { ok: true } };
    },
  };
}

function contractError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

/**
 * Install one scenario. Returns the handles a test asserts on. `_resetForTests()` runs FIRST so a
 * case can never inherit the previous case's fakes.
 */
function scenario({ population, hubRole, forward, enabledHubIds = [], selfHubEnabled = false, members = [] } = {}) {
  const pop = population || fakePopulation();
  const role = hubRole || fakeHubRole();
  const fwd = forward || fakeForward();
  autoMainMachine._resetForTests();
  autoMainMachine.configure({
    population: pop,
    hubRole: role,
    enabledHubIds: () => enabledHubIds,
    selfHubEnabled: () => selfHubEnabled,
    poolMemberIds: () => members,
    forwardOwnerRoute: fwd.fn,
  });
  return { pop, role, fwd };
}

test.after(() => {
  autoMainMachine._resetForTests();
  delete process.env.CTM_AUTO_MAIN_MACHINE;
});

// --- one hub, no assignment --------------------------------------------------------------------

test('one enabled hub and no assignment writes the assignment exactly once, with the request ownerContext', async () => {
  const { pop, role, fwd } = scenario({ enabledHubIds: [OTHER], members: [] });
  const ctx = ownerCtx();

  const result = await autoMainMachine.ensureAutomaticMainMachine(ctx, { reason: 'pool_create' });

  assert.equal(result.state, 'assigned');
  assert.equal(result.mainMachineId, OTHER);
  assert.equal(pop.writes.length, 1, 'exactly one assignment write');
  const write = pop.writes[0];
  // The assignment is the one the REAL contract validator accepted.
  assert.deepEqual(write.input.assignment, {
    poolId: 'pool-1',
    authorityId: SELF,
    revision: 1,
    coordinatorIds: [OTHER],
  });
  assert.equal(write.input.expectedRevision, 0, 'first write is revision 0 — no overwrite of anything');
  assert.equal(write.ctx, ctx, 'the REQUEST ownerContext is passed through, never a rebuilt one');
  // Local only: the main machine is ANOTHER box, so this machine writes none of its own rows (and
  // certainly does not record a local row pointing at the remote hub).
  assert.deepEqual(result.responsibilities, { 'memory-home': 'skipped', 'fleet-updates': 'skipped' });
  assert.deepEqual(role.writes, [], 'not one responsibility call for a remote hub');
  assert.equal(fwd.calls.length, 0, 'no members to forward to');
});

test('the built assignment is exactly what lib/population-contract.js#validateAssignment accepts', async () => {
  const { pop } = scenario({ enabledHubIds: [OTHER] });
  await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });
  // No adaptation: the module's own shape round-trips the strict validator verbatim.
  assert.deepEqual(validateAssignment(pop.writes[0].input.assignment), pop.writes[0].input.assignment);
});

test('self rule: with no other enabled hub, the machine the owner acted on becomes the main machine', async () => {
  const { pop } = scenario({ enabledHubIds: [], members: [] });
  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });
  assert.equal(result.mainMachineId, SELF);
  assert.deepEqual(pop.writes[0].input.assignment.coordinatorIds, [SELF]);
});

test('self rule: an enabled self hub keeps the job even when another hub exists', async () => {
  const { pop } = scenario({ enabledHubIds: [OTHER], selfHubEnabled: true });
  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'adopt' });
  // The order is [self, ...others]: self is pushed FIRST, and the length gate then makes this a
  // real choice rather than a silent overwrite of the hub that is already configured.
  assert.equal(result.state, 'needs_choice');
  assert.deepEqual(result.hubIds, [SELF, OTHER]);
  assert.equal(pop.writes.length, 0);
});

test('self rule: a promotion counts self, so promoting onto a box that already has a hub asks for a choice', async () => {
  const { pop } = scenario({ enabledHubIds: [OTHER], selfHubEnabled: false });
  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'promote' });
  assert.equal(result.state, 'needs_choice');
  assert.deepEqual(result.hubIds, [SELF, OTHER]);
  assert.equal(pop.writes.length, 0);
});

test('forward: the SAME assignment is forwarded to every other member, sequentially, and an absent channel is reported', async () => {
  const forward = fakeForward({
    results: { [OTHER]: { ok: false, status: 403, payload: { ok: false, code: 'owner_channel_required', settingsUrl: 'http://box.localhost:1/' } } },
  });
  const { pop, fwd } = scenario({ enabledHubIds: [OTHER], members: [SELF, OTHER, 'box-33333333'], forward });

  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });

  assert.equal(result.state, 'assigned');
  assert.deepEqual(fwd.calls.map((c) => c.instanceId), [OTHER, 'box-33333333'], 'self is never forwarded to; order preserved');
  assert.equal(fwd.calls[0].routeName, 'populationSet');
  // The forwarded body is the SAME assignment, at the same revision — a member is told exactly what
  // this machine just wrote, never a re-derived one.
  assert.deepEqual(fwd.calls[0].body, pop.writes[0].input);
  assert.deepEqual(result.forwarded, [
    { targetInstanceId: OTHER, ok: false, code: 'owner_channel_required', settingsUrl: 'http://box.localhost:1/' },
    { targetInstanceId: 'box-33333333', ok: true, code: 'ok' },
  ]);
});

test('forward: a member whose forward THROWS is reported, never fatal to the owner action', async () => {
  const forward = { calls: [], fn: async (instanceId) => { forward.calls.push({ instanceId }); throw new Error('boom'); } };
  const { pop } = scenario({ enabledHubIds: [OTHER], members: [OTHER], forward });
  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });
  assert.equal(result.state, 'failed');
  assert.equal(pop.writes.length, 1, 'the assignment itself already landed; only the forward failed');
});

// --- never overwrite ---------------------------------------------------------------------------

test('an existing assignment is never overwritten', async () => {
  const existing = { poolId: 'pool-1', authorityId: SELF, revision: 4, coordinatorIds: [OTHER] };
  const { pop, role, fwd } = scenario({
    population: fakePopulation({ configured: { configured: true, assignment: existing, revision: 4 } }),
    enabledHubIds: [OTHER],
    members: [OTHER],
  });

  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });

  assert.equal(result.state, 'already_set');
  assert.equal(result.mainMachineId, OTHER);
  assert.equal(pop.writes.length, 0, 'not one assignment write');
  assert.equal(role.writes.length, 0, 'and no responsibility write either — the step stops here');
  assert.equal(fwd.calls.length, 0);
  assert.deepEqual(existing, { poolId: 'pool-1', authorityId: SELF, revision: 4, coordinatorIds: [OTHER] });
});

test('a revision conflict raised by the store reads as already_set, not as a failure', async () => {
  const { pop, role } = scenario({
    population: fakePopulation({ writeError: contractError('population_revision_conflict') }),
    enabledHubIds: [OTHER],
  });
  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });
  assert.equal(result.state, 'already_set');
  assert.equal(pop.writes.length, 1, 'the write was attempted exactly once');
  assert.equal(role.writes.length, 0);
});

// --- two hubs is a real choice -----------------------------------------------------------------

test('two enabled hubs write nothing and ask for a choice', async () => {
  const { pop, role, fwd } = scenario({ enabledHubIds: [OTHER, 'box-33333333'], members: [OTHER] });
  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });
  assert.equal(result.state, 'needs_choice');
  assert.deepEqual(result.hubIds, [OTHER, 'box-33333333']);
  assert.equal(pop.writes.length, 0);
  assert.equal(role.writes.length, 0);
  assert.equal(fwd.calls.length, 0);
});

// --- the flag ---------------------------------------------------------------------------------

test('CTM_AUTO_MAIN_MACHINE=0 disables the step and writes nothing', async () => {
  const saved = process.env.CTM_AUTO_MAIN_MACHINE;
  process.env.CTM_AUTO_MAIN_MACHINE = '0';
  try {
    const { pop, role, fwd } = scenario({ enabledHubIds: [OTHER], members: [OTHER] });
    const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });
    assert.deepEqual(result, { state: 'disabled' });
    assert.equal(pop.writes.length, 0);
    assert.equal(role.writes.length, 0);
    assert.equal(fwd.calls.length, 0);
  } finally {
    if (saved === undefined) delete process.env.CTM_AUTO_MAIN_MACHINE;
    else process.env.CTM_AUTO_MAIN_MACHINE = saved;
  }
});

// --- the remaining early returns ----------------------------------------------------------------

test('no active pool writes nothing', async () => {
  const { pop } = scenario({ population: fakePopulation({ poolId: '' }), enabledHubIds: [OTHER] });
  assert.deepEqual(await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' }), { state: 'no_pool' });
  assert.equal(pop.writes.length, 0);
});

test('a non-owner context writes nothing (the step can never be a way around the owner gate)', async () => {
  for (const ctx of [null, undefined, { isOwner: false, principalId: 'someone' }, { isOwner: true, principalId: '' }]) {
    const { pop } = scenario({ enabledHubIds: [OTHER] });
    assert.deepEqual(await autoMainMachine.ensureAutomaticMainMachine(ctx, { reason: 'pool_create' }), { state: 'not_owner' });
    assert.equal(pop.writes.length, 0);
  }
});

test('a thrown error inside the step is reported as failed and never propagates to the caller action', async () => {
  const { pop } = scenario({
    population: fakePopulation({ writeError: contractError('population_pool_mismatch') }),
    enabledHubIds: [OTHER],
  });
  assert.deepEqual(await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' }), {
    state: 'failed',
    code: 'population_pool_mismatch',
  });
  assert.equal(pop.writes.length, 1);
});

// --- responsibilities (LOCAL ONLY: filled only when the hub IS this machine) ---------------------

test('the hub\'s own rows are filled when the chosen hub IS this machine (no other hub is enabled)', async () => {
  // No other enabled hub → the self rule picks THIS machine, so its own two rows are its to fill.
  const { role } = scenario({ enabledHubIds: [], members: [OTHER] });

  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });

  assert.equal(result.state, 'assigned');
  assert.equal(result.mainMachineId, SELF);
  assert.deepEqual(result.responsibilities, { 'memory-home': 'assigned', 'fleet-updates': 'assigned' });
  assert.deepEqual(role.writes.map((w) => w.input.name), ['memory-home', 'fleet-updates']);
  assert.deepEqual(role.writes.map((w) => w.input.assigneeInstanceId), [SELF, SELF], 'this machine, never a member');
  assert.equal(role.writes[0].input.expectedRevision, 0);
});

test('a REMOTE hub is never written into this machine\'s own store — the store would refuse, and is never asked', async () => {
  // Negative control for the local-only rule: the fake store FAILS both rows, so any attempted write
  // would show up as `failed` in the result. The result must read `skipped` and the log must be empty —
  // the step may not even try (memory-home is sticky; a local row naming a remote hub would be a
  // permanent claim this box never made).
  const hubRole = fakeHubRole({
    failWith: { 'memory-home': contractError('role_not_owner'), 'fleet-updates': contractError('role_not_owner') },
  });
  const { pop, role } = scenario({ hubRole, enabledHubIds: [OTHER], members: [] });

  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });

  assert.equal(result.mainMachineId, OTHER, 'the remote hub IS the main machine');
  assert.deepEqual(result.responsibilities, { 'memory-home': 'skipped', 'fleet-updates': 'skipped' });
  assert.deepEqual(role.writes, [], 'not one responsibility call for a remote hub');
  assert.equal(pop.writes.length, 1, 'the assignment itself still landed');
});

test('an already-assigned memory-home reads already_set and is left unchanged', async () => {
  const existing = { assigneeInstanceId: SELF };
  const hubRole = fakeHubRole({ rows: { 'memory-home': existing }, failWith: { 'memory-home': contractError('migration_required') } });
  const { role } = scenario({ hubRole, enabledHubIds: [] });

  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });

  assert.equal(result.state, 'assigned');
  assert.deepEqual(result.responsibilities, { 'memory-home': 'already_set', 'fleet-updates': 'assigned' });
  assert.deepEqual(role.rows['memory-home'], existing, 'the sticky row did not move');
  assert.deepEqual(role.writes.map((w) => w.input.name), ['memory-home', 'fleet-updates']);
});

test('a role revision conflict on fleet-updates also reads already_set', async () => {
  const hubRole = fakeHubRole({ failWith: { 'fleet-updates': contractError('role_revision_conflict') } });
  const { role } = scenario({ hubRole, enabledHubIds: [] });
  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });
  assert.deepEqual(result.responsibilities, { 'memory-home': 'assigned', 'fleet-updates': 'already_set' });
  assert.equal(role.writes.length, 2);
});

test('any other responsibility refusal is failed, and the assignment that already landed is kept', async () => {
  const hubRole = fakeHubRole({ failWith: { 'memory-home': contractError('role_not_owner') } });
  const { pop } = scenario({ hubRole, enabledHubIds: [] });
  const result = await autoMainMachine.ensureAutomaticMainMachine(ownerCtx(), { reason: 'pool_create' });
  assert.equal(result.state, 'assigned');
  assert.deepEqual(result.responsibilities, { 'memory-home': 'failed', 'fleet-updates': 'assigned' });
  assert.equal(pop.writes.length, 1);
});

// --- the call sites are the four owner handlers, and nothing else -------------------------------

const REPO = path.join(__dirname, '..');
const CODE_ROOTS = ['lib', 'server'];

// This guard walks lib/ and server/ as raw text, but a split entry's body now lives in the entry's
// emitted parts/init (docs/contributing/split-files.md). Map each walked path back to its split
// ENTRY through tools/logical-source.js's manifest index, so the expectations below keep naming the
// entry (`lib/api/machine-pool.js`) and survive a future re-split. A file with no manifest maps to
// itself, so this is a no-op for every unsplit module.
const { loadManifestIndex, repoRoot: toolsRepoRoot } = require('../../../tools/logical-source.js');
const SPLIT_ENTRY_OF = (() => {
  const map = new Map();
  const toolsRoot = toolsRepoRoot();
  for (const [entry, manifest] of loadManifestIndex(toolsRoot)) {
    const entryRel = path.relative(REPO, path.resolve(toolsRoot, entry)).split(path.sep).join('/');
    for (const file of manifest.files) map.set(path.resolve(toolsRoot, file), entryRel);
  }
  return map;
})();
/** The split ENTRY a walked repo-relative path belongs to, else the path unchanged. */
const asSplitEntry = (rel) => SPLIT_ENTRY_OF.get(path.resolve(REPO, rel)) || rel;

function jsFilesUnder(dir) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') out.push(...jsFilesUnder(rel)); }
    else if (entry.name.endsWith('.js')) out.push(rel);
  }
  return out;
}

/** The nearest `function <name>(` above a call line — the handler a call site lives in. */
function enclosingFunction(lines, index) {
  for (let i = index; i >= 0; i -= 1) {
    const match = /^(?:async\s+)?function\s+(\w+)\s*\(/.exec(lines[i]);
    if (match) return match[1];
  }
  return '';
}

test('ensureAutomaticMainMachine is CALLED only from the owner handlers, and the reason each one passes', () => {
  const callSites = [];
  const requires = [];
  for (const dir of CODE_ROOTS) {
    for (const rel of jsFilesUnder(dir)) {
      const source = fs.readFileSync(path.join(REPO, rel), 'utf8');
      const lines = source.split('\n');
      // A CALL is receiver-qualified (`<ns>.ensureAutomaticMainMachine(`). The function DECLARATION
      // (`async function ensureAutomaticMainMachine(`) and the export list can never match this, so
      // the pattern separates "who calls it" from "where it is defined" without a parser.
      for (let i = 0; i < lines.length; i += 1) {
        if (!/\w+\.ensureAutomaticMainMachine\s*\(/.test(lines[i])) continue;
        // NO line numbers: the two API modules are shared with other call sites, and a pinned line
        // would fail them for an unrelated edit above. "Which handler, with which
        // reason" is the property; the enclosing function is resolved structurally, not by offset.
        // The file is normalised to its split entry: the machine-pool call site moved to
        // lib/api/machine-pool/parts/01-refuse-non.js, which reports as lib/api/machine-pool.js.
        callSites.push({ file: asSplitEntry(rel), owner: enclosingFunction(lines, i), reason: (/'([a-z_]+)'\s*\}/.exec(lines[i]) || [])[1] || '' });
      }
      // The top-level `require('…auto-main-machine')` moved to the entry's init file; normalise it
      // back to the entry so the "reachable only from these modules" assertion keeps naming modules.
      if (/require\(['"][^'"]*auto-main-machine['"]\)/.test(source)) requires.push(asSplitEntry(rel));
    }
  }
  // Exactly four call expressions — the four owner moments — each in a named owner handler,
  // each with its own reason. A timer, boot hook or sweep that started calling this would land here
  // as a fifth row and fail, which is the whole point of this guard.
  assert.deepEqual(callSites, [
    { file: 'lib/api/hub-role.js', owner: 'handleCommit', reason: 'promote' },
    { file: 'lib/api/hub-role.js', owner: 'handlePopulationAssignmentAuto', reason: 'finish' },
    // The orchestrator's inline localCall: it runs ONLY on the `self` channel (routeOwnerRequestInner),
    // so it is the same "promote THIS machine" moment as handleCommit, reached by the dashboard route.
    { file: 'lib/api/hub-role.js', owner: 'register', reason: 'promote' },
    { file: 'lib/api/machine-pool.js', owner: '_autoMainMachine', reason: '' },
  ]);
  // ... and the module is reachable only from the two API modules plus the boot composition. No
  // scheduler, no lifecycle controller, no peer module holds it. Every row names a split ENTRY: the
  // require lives in lib/api/machine-pool/init/01.js (→ lib/api/machine-pool.js) and in
  // server/init/13.js, itself an emitted member of the pre-existing server.js split (→ server.js,
  // the boot composition this comment names).
  assert.deepEqual([...requires].sort(), ['lib/api/hub-role.js', 'lib/api/machine-pool.js', 'server.js']);
});

test('the flag is registered in exactly one file and has no raw process.env read outside lib/env-flags.js', () => {
  const registrations = [];
  const rawReads = [];
  for (const dir of [...CODE_ROOTS, 'bin']) {
    for (const rel of jsFilesUnder(dir)) {
      const source = fs.readFileSync(path.join(REPO, rel), 'utf8');
      if (/registerFlag\(\s*'CTM_AUTO_MAIN_MACHINE'/.test(source)) registrations.push(rel);
      for (const line of source.split('\n')) {
        if (/^\s*(\/\/|\/\*|\*)/.test(line)) continue; // a comment CITING the name is not a read
        if (/process\.env\.CTM_AUTO_MAIN_MACHINE/.test(line)) rawReads.push(`${rel}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(registrations, ['lib/auto-main-machine-flag.js']);
  // tools/flag-lint.js owns the "raw CTM_/MEMDA_ read outside lib/env-flags.js" rule; this is the same
  // property stated for THIS flag, so the read site cannot drift in behind a green lint run.
  assert.deepEqual(rawReads, []);
});

// ------------------------------------------------------------------------------------------------
// The HANDLER HALF — call sites 1-2
//
// The two owner POOL verbs run the step as their LAST step and put its result in their own JSON
// answer. These cases call the REAL handlers (lib/api/machine-pool.js) with injected fakes — no
// server, no network, no DB — and assert the contract the handler owes: `mainMachine` is present,
// and a step that is disabled, unowned or broken never turns a successful pool action into a failure.
//
// (They live here rather than in tests/machine-pool.test.js because that file is already at the
// file-size cap; the lead can move them if a split of that file is preferred.)
// ------------------------------------------------------------------------------------------------

const machinePoolApi = require('../lib/api/machine-pool');

const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = 'ctmpool1_abcdefghijkl.Zm9vYmFyYmF6cXV1eAAA-_9testsecret000000000000000';
const AUTO_MEMBER = 'box-88888888';

/** A pool double with exactly the methods the two handlers touch. */
function autoFakePool({ hasPool = false, poolId = POOL_ID, memberIds = [] } = {}) {
  const members = [...memberIds];
  let exists = hasPool;
  return {
    members: () => members,
    hasPool: () => exists,
    ensurePool: async () => { exists = true; return poolId; },
    poolId: () => poolId,
    token: () => POOL_TOKEN,
    isMember: (id) => members.includes(String(id)),
    addMember: async (id) => { members.push(String(id)); },
    bumpRoster: async () => ({ revision: 1, updatedAt: 0, by: 'self' }),
    rosterVersion: () => ({ revision: 0, updatedAt: 0, by: '' }),
    setMembers: async () => {},
    setRosterVersion: async () => {},
    isCurrent: () => true,
    secretGeneration: () => 0,
  };
}

/**
 * Configure the real pool API module and the real automatic step, then hand back the captured
 * replies. `auto` is merged into the step's population deps, so a case names the outcome it wants.
 */
function autoHarness({
  pool = autoFakePool(),
  db = { listMachineRows: () => [] },
  fetchImpl = null,
  auto = {},
  memberIds = [],
  forwardOwnerRoute = async () => ({ ok: true, status: 200, payload: { ok: true } }),
} = {}) {
  const sent = [];
  autoMainMachine._resetForTests();
  autoMainMachine.configure({
    population: {
      selfInstanceId: () => 'self-instance',
      activePoolId: () => pool.poolId(),
      currentPopulationConfiguration: () => ({ configured: false, assignment: null, revision: 0 }),
      setPopulationConfiguration: async () => ({ ok: true, revision: 1 }),
      validateAssignment: () => {},
      ...auto,
    },
    hubRole: { setMachineResponsibility: async () => ({ ok: true }) },
    enabledHubIds: () => [],
    selfHubEnabled: () => false,
    poolMemberIds: () => memberIds,
    forwardOwnerRoute,
  });
  machinePoolApi.configure({
    db,
    pool,
    machineSelf: {},
    registry: {},
    readJsonRequestBody: async () => ({}),
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    ready: Promise.resolve(),
    fetchImpl,
  });
  return { sent };
}

/** The owner principal `ownerContextFor(req)` accepts (a loopback browser, not a machine credential). */
function autoOwnerRequest() {
  return { headers: {}, ctmAuth: { authenticated: true, isLoopback: true, principalId: 'owner-local' } };
}

test('handler: POST /api/pool/create answers with the automatic main machine result', async () => {
  const { sent } = autoHarness();
  await machinePoolApi.handlePoolCreate(autoOwnerRequest(), {});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].payload.ok, true);
  // No other enabled hub and reason 'pool_create' → this machine becomes the main machine.
  assert.equal(sent[0].payload.mainMachine.state, 'assigned');
  assert.equal(sent[0].payload.mainMachine.mainMachineId, 'self-instance');
  assert.deepEqual(sent[0].payload.mainMachine.forwarded, []);
});

test('handler: POST /api/pool/adopt-legacy carries it on the "nothing new to adopt" path when a pool exists', async () => {
  const { sent } = autoHarness({ pool: autoFakePool({ hasPool: true, memberIds: [AUTO_MEMBER] }) });
  await machinePoolApi.handleAdoptLegacy(autoOwnerRequest(), {});
  assert.deepEqual(sent[0].payload.results, [], 'nothing was adopted — the early return still ran the step');
  assert.equal(sent[0].payload.poolId, POOL_ID);
  assert.equal(sent[0].payload.mainMachine.state, 'assigned');
  assert.equal(sent[0].payload.mainMachine.mainMachineId, 'self-instance');
});

test('handler: POST /api/pool/adopt-legacy carries it after the roster push', async () => {
  // Set/clear per test, never at module top level: the roster push is a SIGNED peer dial, so
  // it needs this hub's own peer id — lib/remote-machine-create.js `buildPeerControlHeaders` refuses
  // an unsigned push (`peer_sign_failed`/`keyid_empty`) when no identity is resolvable, and this
  // harness has no DB to derive one from.
  const savedInstanceId = process.env.CTM_INSTANCE_ID;
  process.env.CTM_INSTANCE_ID = 'self-instance';
  try {
    const db = {
      listMachineRows: () => [{
        instanceId: AUTO_MEMBER,
        url: 'http://box.localhost:9/',
        enabled: 1,
        health: 'reachable',
        lastSeenAt: 1_700_000_000_000,
      }],
    };
    const { sent } = autoHarness({
      pool: autoFakePool({ hasPool: false }),
      db,
      // Both the adopt-invite hand-off and the roster push answer 200 — the real dial shape.
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    });
    await machinePoolApi.handleAdoptLegacy(autoOwnerRequest(), {});
    assert.deepEqual(sent[0].payload.results, [{ id: AUTO_MEMBER, adopted: true }]);
    assert.deepEqual(sent[0].payload.pushed, [AUTO_MEMBER]);
    assert.equal(sent[0].payload.mainMachine.state, 'assigned');
  } finally {
    if (savedInstanceId === undefined) delete process.env.CTM_INSTANCE_ID;
    else process.env.CTM_INSTANCE_ID = savedInstanceId;
  }
});

test('handler: an automatic step that FAILS still answers 200 for the pool action', async () => {
  const { sent } = autoHarness({
    auto: { setPopulationConfiguration: async () => { throw Object.assign(new Error('nope'), { code: 'population_pool_mismatch' }); } },
  });
  await machinePoolApi.handlePoolCreate(autoOwnerRequest(), {});
  assert.equal(sent[0].status, 200, 'the owner action succeeded — the step is a report, not a precondition');
  assert.deepEqual(sent[0].payload.mainMachine, { state: 'failed', code: 'population_pool_mismatch' });
});

test('handler: a step that THROWS is reported as failed, never as a 500', async () => {
  const { sent } = autoHarness({
    memberIds: [AUTO_MEMBER],
    forwardOwnerRoute: async () => { throw new Error('boom'); },
  });
  await machinePoolApi.handlePoolCreate(autoOwnerRequest(), {});
  assert.equal(sent[0].status, 200);
  // The module catches its own throw and answers `{state:'failed', code}` — never an exception out of
  // the pool handler, and never a 500 on an action that did succeed.
  assert.deepEqual(sent[0].payload.mainMachine, { state: 'failed', code: 'auto_main_machine_failed' });
});

test('handler: a caller with no OWNER principal skips the step with not_owner and still gets its pool answer', async () => {
  const { sent } = autoHarness();
  // Authenticated, non-loopback, not owner-labeled: the auth wall admits it, the pool handler does
  // not refuse it (it is not a machine credential), and the step declines to run.
  const req = { headers: {}, ctmAuth: { authenticated: true, isLoopback: false, owner: false, principalId: 'someone' } };
  await machinePoolApi.handlePoolCreate(req, {});
  assert.equal(sent[0].status, 200);
  assert.deepEqual(sent[0].payload.mainMachine, { state: 'not_owner' });
});

test('handler: CTM_AUTO_MAIN_MACHINE=0 turns the step off for the pool verbs too, and writes nothing', async () => {
  const saved = process.env.CTM_AUTO_MAIN_MACHINE;
  process.env.CTM_AUTO_MAIN_MACHINE = '0';
  try {
    const { sent } = autoHarness();
    await machinePoolApi.handlePoolCreate(autoOwnerRequest(), {});
    assert.equal(sent[0].status, 200);
    assert.deepEqual(sent[0].payload.mainMachine, { state: 'disabled' });
  } finally {
    if (saved === undefined) delete process.env.CTM_AUTO_MAIN_MACHINE;
    else process.env.CTM_AUTO_MAIN_MACHINE = saved;
  }
});

test('handler: a view that throws contributes nothing — the step still finishes', async () => {
  const { sent } = autoHarness({ auto: { currentPopulationConfiguration: () => { throw new Error('boom'); } } });
  await machinePoolApi.handlePoolCreate(autoOwnerRequest(), {});
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].payload.mainMachine.state, 'assigned', 'an unreadable view is not an unreadable pool');
});

// --- the two hub-role call sites -----------------------------------------------------------------

const hubRoleApi = require('../lib/api/hub-role');
const { getHttpAuthRule } = require('../lib/auth-rules');

/**
 * Drive the handler directly, with the owner principal the auth wall would have resolved.
 *
 * NOT through lib/api-router on purpose: the tier classifier tags a `require('../lib/api-router')`
 * in a tests/ file as integration (the "requires-heavy-module" rule), and this file is the unit home for the
 * local-only step. The real dispatch of the literal path is covered by the route-golden parity test
 * (tests-integration/api-router-parity.test.js) plus the registration assertion below.
 */
async function hubRoleCall(auth) {
  const res = {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; return this; },
  };
  const req = { method: 'POST', headers: {}, ctmAuth: auth };
  await hubRoleApi.handlePopulationAssignmentAuto(req, res, new URL('http://localhost/api/population-assignment/auto'), {});
  return { res };
}

test('POST /api/population-assignment/auto answers {ok:true, mainMachine} — the "finish" call site', async () => {
  autoMainMachine._resetForTests();
  autoMainMachine.configure({
    population: {
      selfInstanceId: () => 'self-instance',
      activePoolId: () => POOL_ID,
      currentPopulationConfiguration: () => ({ configured: false, assignment: null, revision: 0 }),
      setPopulationConfiguration: async () => ({ ok: true, revision: 1 }),
    },
    hubRole: { setMachineResponsibility: async () => ({ ok: true }) },
    enabledHubIds: () => [OTHER],
    selfHubEnabled: () => false,
    poolMemberIds: () => [],
    forwardOwnerRoute: async () => ({ ok: true, status: 200, payload: { ok: true } }),
  });
  // The route is its own EXACT row — a literal path, not a sibling of the GET/PUT pair — and it is
  // wired into register()'s table (a handler that exists but is never registered is not a route).
  // The router itself is exercised by tests-integration/api-router-parity.test.js, which compares
  // the registered union against the checked-in route golden.
  const hubRoleSource = fs.readFileSync(path.join(REPO, 'lib/api/hub-role.js'), 'utf8');
  assert.match(
    hubRoleSource,
    /\{\s*method:\s*'POST',\s*path:\s*'\/api\/population-assignment\/auto',\s*handler:\s*handlePopulationAssignmentAuto\s*\}/,
    'register() must declare the owner "Finish setup" route',
  );

  // The auth row: admin + step-up remote, NOT loopbackOnly (the page calls it
  // from a browser), NOT peerControl (an owner action is never a peer verb).
  const authRule = getHttpAuthRule('POST', '/api/population-assignment/auto');
  assert.ok(authRule, 'the route has an auth row');
  assert.equal(authRule.scope, 'admin');
  assert.equal(authRule.mutation, true);
  assert.equal(authRule.stepUp, 'remote');
  assert.equal(authRule.loopbackOnly, undefined);
  assert.equal(authRule.peerControl, undefined);

  const { res } = await hubRoleCall({ authenticated: true, isLoopback: true, principalId: 'owner-local' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    ok: true,
    mainMachine: {
      state: 'assigned',
      mainMachineId: OTHER,
      forwarded: [],
      // Another box is the main machine → local only: no responsibility row is written here.
      responsibilities: { 'memory-home': 'skipped', 'fleet-updates': 'skipped' },
    },
  });
});

test('the "finish" route refuses a non-owner principal with 403 not_owner and runs no step', async () => {
  autoMainMachine._resetForTests();
  autoMainMachine.configure({
    population: { activePoolId: () => POOL_ID },
    hubRole: { setMachineResponsibility: async () => ({ ok: true }) },
    enabledHubIds: () => [OTHER],
    selfHubEnabled: () => false,
    poolMemberIds: () => [],
    forwardOwnerRoute: async () => ({ ok: true, status: 200, payload: { ok: true } }),
  });
  const { res } = await hubRoleCall({ authenticated: true, isLoopback: false, owner: false, principalId: 'someone' });
  assert.deepEqual(res.body, { ok: false, code: 'not_owner' });
  assert.equal(res.status, 403);
});


test('runtime enabled-hub view preserves live registry reads, filtering and unknown fallback', () => {
  const { enabledHubIdsFromRuntime } = require('../lib/auto-main-machine');
  const db = {}, rows = [
    { instanceId: 'hub-a', enabled: true, hub: { enabled: true } },
    { instanceId: 'disabled', enabled: false, hub: { enabled: true } },
    { instanceId: 'not-hub', enabled: true, hub: { enabled: false } },
    { instanceId: '', hub: { enabled: true } }, null,
  ];
  let calls = 0;
  const registry = { listMachines(options) { assert.equal(this, registry); assert.equal(options.db, db); calls++; return { machines: rows }; } };
  assert.deepEqual(enabledHubIdsFromRuntime({ machineRegistry: registry, dbModule: db }), ['hub-a']);
  assert.equal(calls, 1);
  rows.push({ instanceId: 'hub-b', hub: { enabled: true } });
  assert.deepEqual(enabledHubIdsFromRuntime({ machineRegistry: registry, dbModule: db }), ['hub-a', 'hub-b']);
  assert.equal(calls, 2, 'each runtime call reads current registry state');
  assert.deepEqual(enabledHubIdsFromRuntime({ machineRegistry: { listMachines() { throw new Error('unreadable fixture registry'); } }, dbModule: db }), []);
  const unreadable = {};
  Object.defineProperty(unreadable, 'machineRegistry', { get() { throw new Error('unreadable runtime getter'); } });
  assert.deepEqual(enabledHubIdsFromRuntime(unreadable), [], 'runtime property access remains inside the fallback boundary');
  let currentDb = db;
  const order = [], liveRegistry = {
    get listMachines() {
      order.push('method');
      return function(options) { assert.equal(this, liveRegistry); assert.equal(options.db, currentDb); order.push('call'); return { machines: [] }; };
    },
  };
  const runtime = { machineRegistry: liveRegistry, get dbModule() { order.push('db'); return currentDb; } };
  assert.deepEqual(enabledHubIdsFromRuntime(runtime), []);
  assert.deepEqual(order, ['method', 'db', 'call'], 'receiver and property evaluation order match the original callback');
  currentDb = {};
  assert.deepEqual(enabledHubIdsFromRuntime(runtime), [], 'the runtime db binding is read on every call');
  assert.deepEqual(enabledHubIdsFromRuntime({ get machineRegistry() { throw new Error('getter failure'); } }), []);
});

test('runtime enabled-hub extraction preserves getter order and catches each unavailable view', () => {
  const { enabledHubIdsFromRuntime } = autoMainMachine;
  const events = [];
  const db = {};
  const registry = { listMachines(options) {
    assert.equal(this, registry);
    assert.equal(options.db, db);
    events.push('listMachines');
    return { machines: [{ instanceId: 'current-hub', hub: { enabled: true } }] };
  } };
  const runtime = {
    get machineRegistry() { events.push('machineRegistry'); return registry; },
    get dbModule() { events.push('dbModule'); return db; },
  };
  assert.deepEqual(enabledHubIdsFromRuntime(runtime), ['current-hub']);
  assert.deepEqual(events, ['machineRegistry', 'dbModule', 'listMachines']);
  for (const unavailable of [
    { get machineRegistry() { throw new Error('unavailable registry'); } },
    { machineRegistry: registry, get dbModule() { throw new Error('unavailable db view'); } },
    { machineRegistry: { listMachines() { return null; } }, dbModule: db },
  ]) assert.deepEqual(enabledHubIdsFromRuntime(unavailable), []);
});

test('actual startup composition reads the enabled-hub registry lazily on each owner callback', () => {
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(REPO, 'server/init/13.js'), 'utf8');
  const begin = source.indexOf("S.autoMainMachine = require('../../lib/auto-main-machine');");
  const end = source.indexOf('// The bounded population RUNTIME', begin);
  assert.ok(begin >= 0 && end > begin, 'execute the actual authored composition only');
  let configured;
  let calls = 0;
  const rows = [{ instanceId: 'first-hub', hub: { enabled: true } }];
  const runtime = {
    populationConfiguration: {}, hubRoleStore: {},
    get machineRegistry() {
      calls++;
      return { listMachines() { return { machines: rows }; } };
    },
    dbModule: {},
  };
  vm.runInNewContext(source.slice(begin, end), {
    S: runtime,
    require(spec) {
      assert.equal(spec, '../../lib/auto-main-machine');
      return { ...autoMainMachine, configure(deps) { configured = deps; } };
    },
  });
  assert.equal(calls, 0, 'startup does not read the lazy registry or run owner actions');
  assert.deepEqual(Array.from(configured.enabledHubIds()), ['first-hub']);
  rows.push({ instanceId: 'second-hub', hub: { enabled: true } });
  assert.deepEqual(Array.from(configured.enabledHubIds()), ['first-hub', 'second-hub']);
  assert.equal(calls, 2);
});

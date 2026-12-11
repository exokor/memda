'use strict';

// @test-inputs: ../lib/program/lane-machine.js ../lib/program/store-read.js ../lib/program/board.js ../lib/machine-identity-continuity.js ../lib/storage/hub-role-store.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/remote-machine-catalog.js ../lib/program/pool-flag.js ../lib/program/watchdog-lane-resume.js

// a re-minted box must not strand its own program lanes.
//
//   (1) a lane carrying a PROVEN alias id reads as LOCAL on the successor box (so the
//            level-triggered resume picks it up);
//   (2) a lane carrying an id the catalog does not know gets board flag `machine_unknown` and
//            `laneMachineUnknown(lane, {catalog}) === true` (the fact echoed on the ledger as
//            `lane_machine_unknown`);
//   (3) a lane with an EMPTY machine id is local and is never unknown.
//
// TIER: unit. A real in-memory better-sqlite3 program store plus the REAL machine catalog module
// configured through its documented host seam (a registry view + this box's own id — the same seam
// tests/program-events-relay.test.js uses). No socket, no port, no real machine.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createHubRoleStore } = require('../lib/storage/hub-role-store');
const { buildBoard, laneMachineOf, machineEvidenceFor } = require('../lib/program/board');
const { canonicalLaneMachineId, laneMachineUnknown } = require('../lib/program/lane-machine');
const { isLocalLane } = require('../lib/program/watchdog-lane-resume');
const continuity = require('../lib/machine-identity-continuity');
const catalog = require('../lib/remote-machine-catalog');

const INST_A = 'inst-home-a'; // this box
const INST_B = 'inst-box-b'; // a DIFFERENT machine
const ALIAS_OLD = `${INST_A}-old`; // a proven prior id of THIS box
const VANISHED = 'inst-vanished-c9'; // an id the catalog has never heard of
const PROGRAM = 'prg-6b';
const TICKET = 'lane_6b';
const TL = 'sess-tl';
const AT = '2026-12-05T00:00:00.000Z';

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  catalog._resetForTests();
  continuity._resetForTests();
});

function openDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

/** A program with ONE lane whose `machine_id` is `machineId`. */
function seedLane(db, machineId) {
  db.prepare(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at, ended_at)
      VALUES (?,?,?,?,?,?,?,?,?,NULL)`).run(PROGRAM, PROGRAM, 'prog-label', 'sess-em', '{}', 1, 'active', AT, AT);
  db.prepare(`INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
      ctm_session_id, machine_id, harness, model_choice_json, placement_json, waiting_on_json, stall_count, delivery_error, ended_json, created_at, updated_at, done_criteria_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,NULL)`).run(
    TICKET, PROGRAM, 'lane-6b', 'lane-6b', 'implementation', 'multi_wp', '', '', '', TL, machineId, null, '{}', null, null, 0, AT, AT,
  );
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at) VALUES (?,?,?,?,?,?)')
    .run(TL, PROGRAM, 'tl', TICKET, 0, AT);
}

/** The catalog's documented host seam (the same one tests/program-events-relay.test.js uses). */
function configureCatalog({ machines = [] } = {}) {
  catalog._resetForTests();
  catalog.configure({
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    localSession: () => false,
    localInstanceId: () => INST_A,
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => Date.now(),
    log: { warn() {}, error() {}, log() {} },
  });
}

/** Record a PROVEN old→new alias through the SAME owner surface production uses. */
async function recordAlias(priorId, successorId) {
  const { db } = openDb();
  const hub = createHubRoleStore({ getCoreDb: () => db });
  await continuity.recordAlias({ priorId, successorId, proof: 'probe', at: 1, db: { hubRoleStoreMutate: (op, args) => hub.mutate(op, args) } });
}

// ================================================================================================
// (1) — an alias id resolves to the successor and reads LOCAL
// ================================================================================================

test('canonicalLaneMachineId resolves a proven alias, is a no-op for an unaliased/empty id', async () => {
  continuity._resetForTests();
  assert.equal(canonicalLaneMachineId(''), '', 'the empty id stays empty (this machine / no machine)');
  assert.equal(canonicalLaneMachineId(null), '');
  assert.equal(canonicalLaneMachineId(undefined), '');
  assert.equal(canonicalLaneMachineId(ALIAS_OLD), ALIAS_OLD, 'no alias recorded -> the raw id');
  await recordAlias(ALIAS_OLD, INST_A);
  assert.equal(canonicalLaneMachineId(ALIAS_OLD), INST_A, 'the proven edge resolves to the successor');
  assert.equal(canonicalLaneMachineId(INST_A), INST_A, 'a terminal id is its own canonical id');
  assert.equal(canonicalLaneMachineId(VANISHED), VANISHED, 'an id with no edge is unchanged');
  continuity._resetForTests();
});

test('a lane carrying an alias id reads as local on the successor box (board + local filter)', async () => {
  continuity._resetForTests();
  const { db } = openDb();
  seedLane(db, ALIAS_OLD);
  // INST_B is a REGISTERED machine, so "unknown" would be a real verdict if it fired — proving the
  // alias lane is local by RESOLUTION, not by the catalog being empty.
  configureCatalog({ machines: [{ instanceId: INST_B, displayName: 'box-b', url: 'http://127.0.0.1:9/x', enabled: true, health: 'reachable' }] });
  await recordAlias(ALIAS_OLD, INST_A);

  const lane = buildBoard(db, PROGRAM, {}).lanes[0];
  assert.equal(lane.machine, INST_A, 'the board row shows the RESOLVED id');
  assert.notEqual(lane.stage.badge, 'machine_unknown', 'an aliased lane is this box, never unknown');
  assert.equal(laneMachineOf(db, TL), INST_A, 'the session->lane machine read resolves too');

  // The local filter is fed the resolved id (store-read canonicalizes), so the lane is resumable.
  assert.equal(isLocalLane({ machineId: lane.machine }, INST_A), true, 'the resolved lane reads local');
  assert.equal(isLocalLane({ machineId: ALIAS_OLD }, INST_A), false,
    'the RAW id alone is not local — the resolve is what makes it local (the bug)');

  continuity._resetForTests();
});

// ================================================================================================
// (2) — an id the catalog does not know is flagged
// ================================================================================================

test('an id unknown to the catalog yields machine_unknown on the board and laneMachineUnknown true', () => {
  configureCatalog({ machines: [{ instanceId: INST_B, displayName: 'box-b', url: 'http://127.0.0.1:9/x', enabled: true, health: 'reachable' }] });
  const { db } = openDb();
  seedLane(db, VANISHED);
  assert.equal(laneMachineUnknown({ machineId: VANISHED }, { catalog }), true, 'the catalog does not know this machine');
  const lane = buildBoard(db, PROGRAM, {}).lanes[0];
  assert.equal(lane.machine, VANISHED);
  assert.equal(lane.stage.badge, 'machine_unknown', 'the board flags a machine it cannot place');
});

test('a KNOWN but unreachable machine keeps its badge, never machine_unknown', () => {
  configureCatalog({ machines: [{ instanceId: INST_B, displayName: 'box-b', url: 'http://127.0.0.1:9/x', enabled: true, health: 'unreachable' }] });
  const { db } = openDb();
  seedLane(db, INST_B);
  assert.equal(laneMachineUnknown({ machineId: INST_B }, { catalog }), false, 'the catalog knows it');
  const lane = buildBoard(db, PROGRAM, {}).lanes[0];
  assert.equal(lane.stage.badge, 'machine_unreachable', 'badge wins; the two are mutually exclusive');
});

// ================================================================================================
// (3) — an empty id is local and never unknown
// ================================================================================================

test('an empty machine id is local and never unknown, even with a populated catalog', () => {
  configureCatalog({ machines: [{ instanceId: INST_B, displayName: 'box-b', url: 'http://127.0.0.1:9/x', enabled: true, health: 'reachable' }] });
  const { db } = openDb();
  seedLane(db, '');
  assert.equal(laneMachineUnknown({ machineId: '' }, { catalog }), false);
  assert.equal(laneMachineUnknown({ machineId: null }, { catalog }), false);
  assert.equal(laneMachineUnknown(null, { catalog }), false);
  assert.equal(laneMachineOf(db, TL), '', "'' = this machine");
  const lane = buildBoard(db, PROGRAM, {}).lanes[0];
  assert.equal(lane.stage.badge, undefined, 'a local lane carries no machine badge');
  assert.equal(machineEvidenceFor('', TL).known, false, 'a local lane is never asked of the catalog');
});

// ================================================================================================
// The failure paths of the new helper (no catalog / a faulty catalog)
// ================================================================================================

test('laneMachineUnknown degrades to false when there is no catalog, no machines, or a fault', () => {
  // no catalog at all -> "no claim"
  assert.equal(laneMachineUnknown({ machineId: VANISHED }, {}), false);
  assert.equal(laneMachineUnknown({ machineId: VANISHED }, { catalog: null }), false);
  assert.equal(laneMachineUnknown({ machineId: VANISHED }), false);
  // a catalog with no `findMachine` -> not a catalog we can ask
  assert.equal(laneMachineUnknown({ machineId: VANISHED }, { catalog: { isLocalOwnerId: () => false } }), false);
  // a catalog that knows no machines (single-machine install) -> never "unknown"
  configureCatalog({ machines: [] });
  assert.equal(laneMachineUnknown({ machineId: VANISHED }, { catalog }), false);
  // this box's own id -> local, never unknown
  configureCatalog({ machines: [{ instanceId: INST_B, displayName: 'box-b', url: 'http://127.0.0.1:9/x', enabled: true, health: 'reachable' }] });
  assert.equal(laneMachineUnknown({ machineId: INST_A }, { catalog }), false, 'this box is local');
  // a faulty catalog never throws, and never claims "unknown"
  const throwing = { findMachine: () => { throw new Error('registry down'); }, hasEnabledMachines: () => true, isLocalOwnerId: () => false };
  assert.equal(laneMachineUnknown({ machineId: VANISHED }, { catalog: throwing }), false);
  const throwingLocal = { findMachine: () => null, hasEnabledMachines: () => true, isLocalOwnerId: () => { throw new Error('identity down'); } };
  assert.equal(laneMachineUnknown({ machineId: VANISHED }, { catalog: throwingLocal }), false);
});

test('the board dodges the unknown badge when the catalog carries no machines (single-machine install)', () => {
  configureCatalog({ machines: [] });
  const { db } = openDb();
  seedLane(db, VANISHED);
  const lane = buildBoard(db, PROGRAM, {}).lanes[0];
  assert.equal(lane.stage.badge, undefined, 'nothing to contradict: today\'s world, unchanged');
});

// ================================================================================================
// The migration ensures program_members.machine_id, and successorRekey re-keys a member row
// ================================================================================================

test('the ensure lands program_members.machine_id, and successorRekey rewrites a member row on the dead id', () => {
  const { db } = openDb(); // ensureOnce ran the v64 DDL + ENSURE_ONLY_COLUMNS
  // The column is the MIGRATION's, not a hand-run ALTER: v64's program_members DDL predates it, so the
  // ensure-only path is the only thing that can have put it here.
  assert.equal(db.prepare('PRAGMA table_info(program_members)').all().some((row) => row.name === 'machine_id'), true,
    'v64 ENSURE_ONLY_COLUMNS lands program_members.machine_id on ensure');
  db.prepare(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at, ended_at)
      VALUES (?,?,?,?,?,?,?,?,?,NULL)`).run(PROGRAM, PROGRAM, 'prog-label', 'sess-em', '{}', 1, 'active', AT, AT);
  // A member row naming the DEAD id (the re-mint's prior id), through the column the ensure just added.
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at, machine_id) VALUES (?,?,?,?,?,?,?)')
    .run(TL, PROGRAM, 'tl', null, 0, AT, ALIAS_OLD);

  const hub = createHubRoleStore({ getCoreDb: () => db });
  const result = hub.mutate('successorRekey', { priorId: ALIAS_OLD, successorId: INST_A, at: 9 });
  assert.equal(result.program.program_members, 1, 'the member row naming the dead id moved');
  assert.equal(db.prepare('SELECT machine_id FROM program_members WHERE ctm_session_id = ?').get(TL).machine_id, INST_A,
    'the member now names the successor id');
  // A replay re-keys nothing (the op is idempotent), so an at-least-once caller is safe.
  const again = hub.mutate('successorRekey', { priorId: ALIAS_OLD, successorId: INST_A, at: 10 });
  assert.equal(again.program.program_members, 0, 'a replay re-keys nothing');
});

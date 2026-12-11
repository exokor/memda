'use strict';

// The hub's DEGRADED mirror row for a box session must carry the `model_id` the hub's own
// `startup_tasks` row already stores — the sync applier writes that column
// (db/parts/07-apply-sync.js:81) — and EXACTLY that one model field. No `model_state`/`model_owner`
// is stored anywhere on the hub's box mirror, so inventing one here would attribute an authority the
// box never asserted; the chip must render the stored id and stop falling back to "Model unavailable".
//
// Hermetic: the real lib/remote-machine-catalog.js is driven with an injected db/registry, the same
// seam tests/remote-machine-catalog-pending.test.js uses. No server boots, no port is opened, no db
// is read.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../lib/remote-machine-catalog');
const presentation = require('../public/js/coding-session-model-presentation');

const M1 = 'mirror-box-one';
const SESSION_ID = 'mirror-box-session';

function machineRow(overrides = {}) {
  return {
    instanceId: M1,
    displayName: 'Box One',
    url: `http://127.0.0.1:9/${M1}`,
    enabled: true,
    health: 'unreachable',
    ...overrides,
  };
}

// One hub-persisted `startup_tasks` mirror row. `park_reason: 'remote-mirror'` is what makes
// `_readSyncMirrorRows` treat it as the at-rest box mirror (SYNC_MIRROR_PARK_REASON).
function mirrorTask(overrides = {}) {
  return {
    ctm_session_id: SESSION_ID,
    label: 'Box one',
    type: 'pty',
    park_reason: 'remote-mirror',
    current_owner_instance_id: M1,
    created_at: '2026-11-15T00:00:00Z',
    parked_at: '2026-11-15T00:01:00Z',
    model_id: 'example-opus-model',
    ...overrides,
  };
}

function depsFor(tasks) {
  return { db: { listStartupTasks: () => tasks }, now: () => 1000 };
}

function mirrorRowFor(task) {
  catalog._resetForTests();
  const rows = catalog.mirrorRowsForMachine(machineRow(), depsFor(task ? [task] : []));
  assert.equal(rows.length, 1, 'the at-rest mirror produced exactly one row for the box session');
  return rows[0];
}

test('a mirror row built from a task with model_id carries it', () => {
  const row = mirrorRowFor(mirrorTask({ model_id: 'example-opus-model' }));
  assert.equal(row.model_id, 'example-opus-model', 'the hub stores the model id, so the degraded row keeps it');
});

test('a mirror row whose task has no model_id carries the empty string', () => {
  const row = mirrorRowFor(mirrorTask({ model_id: undefined }));
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'model_id'), true, 'the field is always present');
  assert.equal(row.model_id, '', 'an absent stored model id is the empty string, never a literal');
});

test('model_id is the ONLY model field the mirror row carries', () => {
  const row = mirrorRowFor(mirrorTask({ model_id: 'example-opus-model', model_owner: { ctmSessionId: 'x' }, model_state: { selection: null } }));
  // The task above even carries `model_owner`/`model_state` keys, and neither may leak through: the
  // hub's box mirror has no stored authority, so the row stays a display row plus the one id.
  assert.deepEqual(Object.keys(row).sort(), [
    'cmd', 'createdAt', 'cwd', 'executionHostInstanceId', 'id', 'label', 'lifecycleState', 'machine',
    'machineHealth', 'machineName', 'model_id', 'parkReason', 'parkedAt', 'runtime_type', 'session_type',
    'status', 'title', 'type',
  ], 'the mirror row key set is unchanged except for model_id');
  for (const invented of ['model_state', 'model_owner', 'model_observation_health', 'model_switch_event', 'model_provider_id', 'model_source']) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, invented), false, `${invented} must never be synthesized on a mirror row`);
  }
});

test('degraded merge path: remoteRows() carries the stored model_id for an unreachable box', () => {
  catalog._resetForTests();
  const deps = {
    ...depsFor([mirrorTask({ model_id: 'example-opus-model' })]),
    registry: { listMachines: () => ({ machines: [machineRow()], hubNetworkSuspect: false }) },
    localSession: () => false,
    localInstanceId: () => 'mirror-hub',
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
  };
  const rows = catalog.remoteRows(deps);
  assert.equal(rows.length, 1, 'the unreachable box contributes its one at-rest mirror row');
  assert.equal(rows[0].status, 'parked', 'the degraded look is the parked card');
  assert.equal(rows[0].machineHealth, 'unreachable');
  assert.equal(rows[0].model_id, 'example-opus-model', 'the degraded row survives the merge with its model id');
});

test('client half: the chip renders the model name for a row carrying model_id, not "Model unavailable"', () => {
  // The chip reads `s.meta.model_id` (public/index.html ~:25291); the session-list ingest copies the
  // wire row into `existing.meta = { ...sess }` (~:24451), so the mirror row's own `model_id` is
  // exactly what this call sees.
  const row = mirrorRowFor(mirrorTask({ model_id: 'example-opus-model' }));
  const session = { id: row.id, meta: { ...row } };
  const chip = presentation.sessionModelChipView({}, null, session.meta.model_id, false, {}, session);
  assert.equal(chip.text, 'example-opus-model', 'the stored id headlines the chip');
  assert.notEqual(chip.text, 'Model unavailable');
  assert.equal(chip.unknown, false);
});

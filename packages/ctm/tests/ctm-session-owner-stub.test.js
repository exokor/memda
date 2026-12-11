'use strict';

// @test-inputs: ../db.js ../db/
//
// "a name is not ownership." The hub's ingest fence clause 4 (lib/remote-machine-catalog.js
// `_fenceVerdict`) drops a box row whenever the hub's own ctm_sessions ledger holds that id with a
// blank owner. Before this change, the hub's rename/star of a BOX-owned id wrote a TITLE-ONLY stub there — provider/
// project_path/cwd/origin_instance_id/current_owner_instance_id all '' and no agent_sessions row — so
// clause 4 fenced the box's REAL row out and the session vanished from the hub.
//
// This file drives the REAL db.js read against a REAL cloned temp DB (tests/helpers/temp-db.js
// one initDb per file, never a bare db.initDb) and then feeds its answer into the REAL fence, so the
// contract under test is db.js's own predicate + clause 4's use of it, not a stand-in for either.
//
// The db.js specifier is RESOLVED, never a literal `require('../db')`: the tier-placement classifier
// reads a literal heavy require as an integration signal and a tests/ file deliberately does not pull
// db.js in that way (see tests/domain-tagging-gate.test.js's note); same shape as
// tests/decide-approval.test.js's `require(dbPath)`. That resolved specifier is a dynamic site, so this
// file also carries its `tests/dynamic-requires.json` entry (kind "argument"), and the `@test-inputs`
// header above is the read edge that keeps a db.js change selecting this test.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDb = require('./helpers/temp-db');
const catalog = require('../lib/remote-machine-catalog');

const DB_PATH = require.resolve('../db.js');
const db = require(DB_PATH);

const HUB = 'ctm-hub-wp2';
const HUBS_PRIOR_ID = 'ctm-hub-wp2-prior';
const BOX = 'ctm-box-wp2';

let dir = null;

function core() {
  return db.getDomainDb('core');
}

// The live stub shape: title + user_renamed carry the rename, every ownership column is blank.
function insertSession(id, overrides = {}) {
  core().prepare(`INSERT INTO ctm_sessions
      (id, title, user_renamed, provider, project_path, cwd, origin_instance_id, current_owner_instance_id)
    VALUES (@id, @title, @user_renamed, @provider, @project_path, @cwd, @origin_instance_id, @current_owner_instance_id)`)
    .run({
      id,
      title: 'machine filter',
      user_renamed: 1,
      provider: '',
      project_path: '',
      cwd: '',
      origin_instance_id: '',
      current_owner_instance_id: '',
      ...overrides,
    });
}

function insertAgentRow(ctmSessionId) {
  core().prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)')
    .run(`agent-${ctmSessionId}`, ctmSessionId, 'claude');
}

// The fence's four-clause deps: identity/lineage name this hub (clause 2), no local session holds the
// id (clause 3), and clause 4 reads the REAL db.js ledger function. `log` is silenced so a rejection
// under test never prints.
function fenceDeps(ledgerOwner) {
  return {
    localInstanceId: () => HUB,
    ownerLineage: (instanceId) => instanceId === HUBS_PRIOR_ID,
    localSession: () => false,
    ledgerOwner,
    log: { warn: () => {} },
  };
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-stub-'));
  tempDb.cloneDb(dir, { dbModule: db });
  catalog._resetForTests();
});

after(() => {
  catalog._resetForTests();
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
});

describe('getCtmSessionOwnerRow — a title-only stub is not ownership', () => {
  it('a row with every ownership column blank and no agent row is a title-only stub', () => {
    insertSession('ac2a-stub-1');
    assert.deepEqual(db.getCtmSessionOwnerRow('ac2a-stub-1'),
      { exists: false, currentOwner: '', titleOnlyStub: true });
  });

  it('the same row with provider set is a real local session again', () => {
    insertSession('ac2a-provider-1', { provider: 'claude' });
    assert.deepEqual(db.getCtmSessionOwnerRow('ac2a-provider-1'), { exists: true, currentOwner: '' });
  });

  it('the same row with project_path set is a real local session again', () => {
    insertSession('ac2a-path-1', { project_path: '/Users/example-someone/project' });
    assert.deepEqual(db.getCtmSessionOwnerRow('ac2a-path-1'), { exists: true, currentOwner: '' });
  });

  it('the same row with an agent_sessions row is a real local session again', () => {
    insertSession('ac2a-agent-1');
    insertAgentRow('ac2a-agent-1');
    assert.deepEqual(db.getCtmSessionOwnerRow('ac2a-agent-1'), { exists: true, currentOwner: '' });
  });

  it('a blank-body row the ledger says this instance owns keeps its owner', () => {
    insertSession('ac2a-owned-1', { current_owner_instance_id: 'ctm-x' });
    assert.deepEqual(db.getCtmSessionOwnerRow('ac2a-owned-1'), { exists: true, currentOwner: 'ctm-x' });
  });

  it('an id the hub has no row for is simply absent (no stub flag on the miss path)', () => {
    assert.deepEqual(db.getCtmSessionOwnerRow('ac2a-no-such-row'), { exists: false, currentOwner: '' });
  });
});

describe('the fence keeps the box row when the hub ledger holds only a title-only stub', () => {
  it('a stub for the box id is not ownership — the box row is admitted and never counted localLedger', () => {
    insertSession('ac2b-stub-X');
    const row = { id: 'ac2b-stub-X', label: 'machine filter' };
    const entry = catalog.recordSessionList(BOX, [row],
      fenceDeps((id) => db.getCtmSessionOwnerRow(id)));
    assert.equal(entry.byId.has('ac2b-stub-X'), true, 'the real box row survives clause 4');
    assert.equal(entry.byId.get('ac2b-stub-X'), row, 'and it crosses the fence by reference, unchanged');
    assert.equal(entry.rejected ? entry.rejected.localLedger : 0, 0, 'clause 4 never fired for the stub');
  });

  it('the pre-fix answer the stub used to produce is exactly what drops the row (the regression being fixed)', () => {
    // getCtmSessionOwnerRow used to answer `{ exists: true, currentOwner: '' }` for this same row. Fed
    // through the same fence, that answer rejects the box row at clause 4 — the vanishing session.
    const entry = catalog.recordSessionList(BOX, [{ id: 'ac2b-stub-X' }],
      fenceDeps(() => ({ exists: true, currentOwner: '' })));
    assert.equal(entry.byId.has('ac2b-stub-X'), false, 'the old shape is what fenced the box row out');
    assert.equal(entry.rejected.localLedger, 1);
  });
});

describe('a real pre-multi-machine local session is still fenced out', () => {
  it('a blank-owner row with a provider is the hub\'s own session — clause 4 rejects it', () => {
    insertSession('ac2c-local-X', { provider: 'claude' });
    const entry = catalog.recordSessionList(BOX, [{ id: 'ac2c-local-X', label: 'mine' }],
      fenceDeps((id) => db.getCtmSessionOwnerRow(id)));
    assert.equal(entry.byId.has('ac2c-local-X'), false, 'an unowned real local session is not the box\'s');
    assert.equal(entry.rejected.localLedger, 1);
    assert.equal(entry.rejected.fenceFault, 0, 'clause 4 resolved cleanly');
  });
});

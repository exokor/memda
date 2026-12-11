'use strict';
const S = require('../state');
const STANDBY = 'ctm-hist-standby';



// A second identity over the SAME open database: the standby/leaf half of the protocol, exercising the
// identical store module db.js binds (so both halves are the same code path, only `self` differs).
function storeAs(self) {
  const store = S.createPopulationHistoryStore({
    getCoreDb: () => S.db.getDomainDb('core'),
    getDomainDb: (domain) => S.db.getDomainDb(domain),
    getTableDb: (table) => S.db.dbFor(table),
    selfInstanceId: self,
    // This second store stands in for a DIFFERENT machine inside one test process, so the native
    // applier's own "never apply my own feed" fence has to be lifted for the simulation only
    // (production keeps it: a real standby's local instance id is not the primary's).
    applySyncEntries: (options) => S.db.applySyncEntries({ ...options, allowSelfApply: true }),
    projectStartupTask: (row) => row,
    sessionContentGeneration: () => 1,
    // The raw-file job the store can still be ASKED for has NO reader here, exactly as in
    // production (`db/init/01.js` no longer wires one), so `nextFileSeed` takes its own
    // `typeof readFileSeedSources !== 'function'` branch and refuses by NAME. The old injection spell
    // (`transcriptFileRowsForSession`, deleted with the copy) is gone with the transport it served.
    flushWal: () => {},
  });
  return (op, args) => store.mutate(op, args);
}

/** The owner-pinned configuration: this box is the PRIMARY, `standby` the one standby. */
function useAsPrimary(poolId, { standby = STANDBY, historyMode = 'existing', enabled = true } = {}) {
  const role = S.db.hubRoleStoreMutate('read', {}).role;
  const revision = role ? role.revision : 0;
  S.db.hubRoleStoreMutate('commit', {
    requestId: `hist-role-${revision + 1}`,
    actorPrincipalId: 'owner',
    preflightId: 'hist-preflight',
    expectedRevision: revision,
    enabled,
    historyMode,
    coordinatorIds: [],
  });
  const current = S.db.hubRoleStoreMutate('populationRead', {}).population;
  const assignment = { poolId, authorityId: 'owner-pinned-1', revision: 1, coordinatorIds: [S.SELF, standby] };
  S.db.hubRoleStoreMutate('populationSet', { assignment, expectedRevision: current ? current.revision : 0 });
  return { assignment, digest: S.assignmentDigest(assignment) };
}

function journalRows(poolId) {
  const d = S.db.getDomainDb('core');
  return {
    entries: d.prepare('SELECT * FROM population_history_entries WHERE pool_id = ? ORDER BY source_instance_id, source_seq').all(poolId),
    fanout: d.prepare('SELECT * FROM population_history_fanout WHERE pool_id = ? ORDER BY fanout_seq').all(poolId),
    sources: d.prepare('SELECT * FROM population_history_sources WHERE pool_id = ?').all(poolId),
    replicas: d.prepare('SELECT * FROM population_history_replicas WHERE pool_id = ?').all(poolId),
  };
}

function refusalOf(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

/**
 * This suite simulates two boxes inside ONE process (and therefore one file). A REAL standby has never
 * seen this pool's rows, so before it replays the primary's page the test clears the pool's journal
 * state — that is the state the second box is actually in, and it is what makes "the replica mints no
 * order of its own" and "the raw chunk is applied for real" observable here.
 */
function clearPoolJournal(poolId) {
  const d = S.db.getDomainDb('core');
  d.prepare('DELETE FROM population_history_fanout WHERE pool_id = ?').run(poolId);
  d.prepare('DELETE FROM population_history_entries WHERE pool_id = ?').run(poolId);
  d.prepare('DELETE FROM population_history_sources WHERE pool_id = ?').run(poolId);
  d.prepare('DELETE FROM population_history_replicas WHERE pool_id = ?').run(poolId);
}

function oneEntry(entityType, entityId, extra = {}) {
  return {
    operationId: `op-${entityType}-${entityId}`,
    entityType,
    entityId,
    op: 'upsert',
    payload: { probe: entityId },
    sourceInstanceId: S.SELF,
    currentOwnerInstanceId: S.SELF,
    ...extra,
  };
}

// ---------------------------------------------------------------------------------------------
// B–H: one test per blocker, each one driving the ACTUAL
// store/db path (never a mock) so the fixed behaviour — not the prose — is what is asserted.

/**
 * The hub role row as an ORDINARY BOX has it: `enabled = 0` (explicitly not a serving hub) with a
 * chosen history mode. Written directly because the role store's own demotion path is a separate surface
 * (and deliberately requires an ack); this module must behave correctly for the resulting row either
 * way — membership is the assignment, not this flag.
 */
function setLocalHubRole({ enabled, historyMode }) {
  S.db.getDomainDb('core').prepare(`
    INSERT INTO hub_role (id, enabled, history_mode, revision, state, updated_at)
    VALUES (1, ?, ?, 0, 'unconfigured', ?)
    ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, history_mode = excluded.history_mode
  `).run(enabled ? 1 : 0, historyMode, Date.now());
}
exports.storeAs = storeAs;
exports.useAsPrimary = useAsPrimary;
exports.journalRows = journalRows;
exports.refusalOf = refusalOf;
exports.clearPoolJournal = clearPoolJournal;
exports.oneEntry = oneEntry;
exports.setLocalHubRole = setLocalHubRole;

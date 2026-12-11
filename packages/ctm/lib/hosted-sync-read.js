'use strict';

// Query the table itself rather than sqlite_master: `db` here may be the read-pool
// worker's flip-aware `_readonlyRoutedDb` Proxy, which routes each `.prepare()` call
// by the (first concrete) table name found IN THE SQL TEXT. A bound `?` parameter
// naming the table (the sqlite_master form) gives the router nothing to match, so it
// always fell through to the base file's own schema — reporting a flipped core table
// (ctm_sessions, agent_sessions, ...) as missing once it physically moved to core.db.
function _tableExists(db, table) {
  try {
    db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
    return true;
  } catch {
    return false;
  }
}

function _tableHas(db, table, columns) {
  if (!/^[A-Za-z0-9_]+$/.test(String(table || '')) || !_tableExists(db, table)) return false;
  try {
    const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
    return columns.every((column) => existing.has(column));
  } catch {
    return false;
  }
}

function _countByStatus(db, table) {
  if (!_tableHas(db, table, ['sync_status'])) return {};
  try {
    const rows = db.prepare(
      `SELECT COALESCE(NULLIF(sync_status, ''), 'local_only') AS status, COUNT(*) AS n FROM ${table} GROUP BY status`
    ).all();
    const counts = {};
    for (const row of rows) counts[row.status] = Number(row.n || 0) || 0;
    return counts;
  } catch {
    return {};
  }
}

function readHostedSyncSchemaStatus(db, { identity = null, stateClasses = [] } = {}) {
  const scalar = (sql, fallback) => {
    try { return db.prepare(sql).get() || fallback; } catch { return fallback; }
  };
  const maxSeq = scalar(
    "SELECT MAX(seq) AS seq, SUM(CASE WHEN COALESCE(delivered_at, '') = '' THEN 1 ELSE 0 END) AS pending FROM sync_outbox",
    { seq: 0, pending: 0 }
  );
  const hwm = scalar('SELECT MAX(last_seq) AS seq, COUNT(*) AS sources FROM sync_hwm', { seq: 0, sources: 0 });
  const conflicts = scalar('SELECT COUNT(*) AS n FROM sync_peer_conflicts', { n: 0 });
  const ownershipTables = {
    ctm_sessions: _tableHas(db, 'ctm_sessions', ['origin_instance_id', 'current_owner_instance_id', 'sync_status']),
    agent_sessions: _tableHas(db, 'agent_sessions', ['origin_instance_id']),
    runtime_tasks: _tableHas(db, 'runtime_tasks', ['origin_instance_id']),
    prompts: _tableHas(db, 'prompts', ['origin_instance_id', 'current_owner_instance_id', 'sync_status']),
    folders: _tableHas(db, 'folders', ['origin_instance_id', 'current_owner_instance_id', 'sync_status']),
    synced_entities: _tableExists(db, 'synced_entities'),
    instance_lineage: _tableExists(db, 'instance_lineage'),
    resource_leases: _tableExists(db, 'resource_leases'),
  };
  const classes = Array.isArray(stateClasses) ? stateClasses : [];
  return {
    identity: identity && typeof identity === 'object' ? { ...identity } : null,
    ownership: {
      implemented: Object.values(ownershipTables).every(Boolean),
      tables: ownershipTables,
      rowCounts: {
        ctm_sessions: _countByStatus(db, 'ctm_sessions'),
        prompts: _countByStatus(db, 'prompts'),
        folders: _countByStatus(db, 'folders'),
      },
    },
    outbox: {
      implemented: _tableExists(db, 'sync_outbox') && _tableExists(db, 'sync_applied') && _tableExists(db, 'sync_hwm'),
      lastOutboundSeq: Number(maxSeq.seq || 0) || 0,
      pendingCount: Number(maxSeq.pending || 0) || 0,
      lastInboundSeq: Number(hwm.seq || 0) || 0,
      appliedSourceCount: Number(hwm.sources || 0) || 0,
      conflictCount: Number(conflicts.n || 0) || 0,
    },
    leases: { implemented: _tableExists(db, 'resource_leases') },
    // The transcript-replica table is what phase 4 of
    // buildInstanceSyncStatus reads to report `completed_session_metadata: enabled`.
    transcripts: { implemented: _tableExists(db, 'sync_transcript_replicas') },
    stateClasses: classes,
    state_classes: classes,
  };
}

function readHostedWorkspaceBindings(db, instanceId = '') {
  if (!_tableExists(db, 'workspace_bindings')) return [];
  const id = String(instanceId || '').trim();
  try {
    const rows = id
      ? db.prepare('SELECT * FROM workspace_bindings WHERE host_instance_id = ? ORDER BY logical_id').all(id)
      : db.prepare('SELECT * FROM workspace_bindings ORDER BY host_instance_id, logical_id').all();
    return rows.map((row) => ({
      logicalId: row.logical_id,
      logical_id: row.logical_id,
      id: row.logical_id,
      hostInstanceId: row.host_instance_id,
      host_instance_id: row.host_instance_id,
      hostPath: row.host_path,
      host_path: row.host_path,
      gitRemote: row.git_remote || '',
      git_remote: row.git_remote || '',
      createdAt: row.created_at || '',
      updatedAt: row.updated_at || '',
    }));
  } catch {
    return [];
  }
}

module.exports = {
  readHostedSyncSchemaStatus,
  readHostedWorkspaceBindings,
};

// @a4-section pg-backend/handlers-a mode=object (45 members of object HANDLERS) -- moved verbatim from ../pg-backend.js (V lines 4376-5481) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let HANDLERS, boundedLimit, chainEdgeSelect, chainNodeSelect, chainSelect, classifyPromptDomain, folderSelect,
  permRuleSelect, pgApplySyncSnapshotDomainEntry, pgCountBySyncStatus, pgCurrentHostedInstanceId,
  pgEnsureHostedPrimarySchema, pgHostedToken, pgParseSyncPayload, pgRecordSyncPeerConflict, pgSyncOperationId,
  pgSyncOutboxRow, pgSyncPayloadText, pgTableHasColumns, pgWorkspaceBindingRow, promptJson, promptSelect,
  promptVersionSelect, runSingle, shapeStartupTaskRow, templateSelect, withPgTx;
srv.$mirrors({
  HANDLERS: (v) => { HANDLERS = v; }, boundedLimit: (v) => { boundedLimit = v; },
  chainEdgeSelect: (v) => { chainEdgeSelect = v; }, chainNodeSelect: (v) => { chainNodeSelect = v; },
  chainSelect: (v) => { chainSelect = v; }, classifyPromptDomain: (v) => { classifyPromptDomain = v; },
  folderSelect: (v) => { folderSelect = v; }, permRuleSelect: (v) => { permRuleSelect = v; },
  pgApplySyncSnapshotDomainEntry: (v) => { pgApplySyncSnapshotDomainEntry = v; },
  pgCountBySyncStatus: (v) => { pgCountBySyncStatus = v; },
  pgCurrentHostedInstanceId: (v) => { pgCurrentHostedInstanceId = v; },
  pgEnsureHostedPrimarySchema: (v) => { pgEnsureHostedPrimarySchema = v; },
  pgHostedToken: (v) => { pgHostedToken = v; }, pgParseSyncPayload: (v) => { pgParseSyncPayload = v; },
  pgRecordSyncPeerConflict: (v) => { pgRecordSyncPeerConflict = v; },
  pgSyncOperationId: (v) => { pgSyncOperationId = v; }, pgSyncOutboxRow: (v) => { pgSyncOutboxRow = v; },
  pgSyncPayloadText: (v) => { pgSyncPayloadText = v; }, pgTableHasColumns: (v) => { pgTableHasColumns = v; },
  pgWorkspaceBindingRow: (v) => { pgWorkspaceBindingRow = v; }, promptJson: (v) => { promptJson = v; },
  promptSelect: (v) => { promptSelect = v; }, promptVersionSelect: (v) => { promptVersionSelect = v; },
  runSingle: (v) => { runSingle = v; }, shapeStartupTaskRow: (v) => { shapeStartupTaskRow = v; },
  templateSelect: (v) => { templateSelect = v; }, withPgTx: (v) => { withPgTx = v; },
});
srv.$members(() => ({
// @a4-prelude-end
  // CTM hosted-primary sync metadata
  async getHostedSyncSchemaStatus(pool) {
    await pgEnsureHostedPrimarySchema(pool);
    const tableHas = (table, cols) => pgTableHasColumns(pool, 'ctm', table, cols);
    const maxSeqRow = (await pool.query(
      `SELECT MAX(seq)::bigint AS seq,
              SUM(CASE WHEN COALESCE(delivered_at, '') = '' THEN 1 ELSE 0 END)::bigint AS pending
         FROM ctm.sync_outbox`,
    )).rows[0] || {};
    const hwmRow = (await pool.query(
      `SELECT MAX(last_seq)::bigint AS seq, COUNT(*)::bigint AS sources FROM ctm.sync_hwm`,
    )).rows[0] || {};
    const ownershipTables = {
      ctm_sessions: await tableHas('ctm_sessions', ['origin_instance_id', 'current_owner_instance_id', 'sync_status']),
      prompts: await tableHas('prompts', ['origin_instance_id', 'current_owner_instance_id', 'sync_status']),
      folders: await tableHas('folders', ['origin_instance_id', 'current_owner_instance_id', 'sync_status']),
      synced_entities: !!(await pool.query("SELECT to_regclass('ctm.synced_entities') AS t")).rows[0].t,
    };
    return {
      ownership: {
        implemented: Object.values(ownershipTables).every(Boolean),
        tables: ownershipTables,
        rowCounts: {
          ctm_sessions: await pgCountBySyncStatus(pool, 'ctm_sessions'),
          prompts: await pgCountBySyncStatus(pool, 'prompts'),
          folders: await pgCountBySyncStatus(pool, 'folders'),
        },
      },
      outbox: {
        implemented: true,
        lastOutboundSeq: Number(maxSeqRow.seq || 0) || 0,
        pendingCount: Number(maxSeqRow.pending || 0) || 0,
        lastInboundSeq: Number(hwmRow.seq || 0) || 0,
        appliedSourceCount: Number(hwmRow.sources || 0) || 0,
      },
    };
  },
  async listHostedWorkspaceBindings(pool, [instanceId = '']) {
    await pgEnsureHostedPrimarySchema(pool);
    const id = String(instanceId || '').trim();
    const { rows } = id
      ? await pool.query('SELECT * FROM ctm.workspace_bindings WHERE host_instance_id = $1 ORDER BY logical_id', [id])
      : await pool.query('SELECT * FROM ctm.workspace_bindings ORDER BY host_instance_id, logical_id');
    return rows.map(pgWorkspaceBindingRow);
  },
  async upsertHostedWorkspaceBinding(pool, [binding = {}]) {
    await pgEnsureHostedPrimarySchema(pool);
    const logicalId = pgHostedToken(binding.logicalId || binding.logical_id || binding.id || '', '');
    const hostInstanceId = pgHostedToken(binding.hostInstanceId || binding.host_instance_id || binding.currentOwnerInstanceId || '', '');
    const hostPath = String(binding.hostPath || binding.host_path || binding.path || '').trim();
    const gitRemote = String(binding.gitRemote || binding.git_remote || binding.repoRemote || '').trim();
    if (!logicalId) throw new Error('logical_id required');
    if (!hostInstanceId) throw new Error('host_instance_id required');
    if (!hostPath) throw new Error('host_path required');
    const { rows } = await pool.query(
      `INSERT INTO ctm.workspace_bindings (logical_id, host_instance_id, host_path, git_remote, created_at, updated_at)
       VALUES ($1, $2, $3, $4, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (logical_id, host_instance_id) DO UPDATE SET
         host_path = excluded.host_path,
         git_remote = excluded.git_remote,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
       RETURNING *`,
      [logicalId, hostInstanceId, hostPath, gitRemote],
    );
    return rows[0] || null;
  },
  async seedHostedWorkspaceBindings(pool, [bindings = [], instanceId = '']) {
    await pgEnsureHostedPrimarySchema(pool);
    const id = pgHostedToken(instanceId, '');
    if (!id || !Array.isArray(bindings) || !bindings.length) return 0;
    let count = 0;
    for (const binding of bindings) {
      const hostPath = String(binding.hostPath || binding.host_path || '').trim();
      const logicalId = pgHostedToken(binding.logicalId || binding.logical_id || binding.id || '', '');
      if (!hostPath || !logicalId) continue;
      await pool.query(
        `INSERT INTO ctm.workspace_bindings (logical_id, host_instance_id, host_path, git_remote, created_at, updated_at)
         VALUES ($1, $2, $3, $4, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
         ON CONFLICT (logical_id, host_instance_id) DO UPDATE SET
           host_path = excluded.host_path,
           git_remote = excluded.git_remote,
           updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
        [logicalId, id, hostPath, String(binding.gitRemote || binding.git_remote || binding.repoRemote || '').trim()],
      );
      count += 1;
    }
    return count;
  },
  async updateStartupTaskWorkspaceMapping(pool, [sessionId, mapping = {}]) {
    await pgEnsureHostedPrimarySchema(pool);
    const id = String(sessionId || '').trim();
    if (!id) return 0;
    const res = await pool.query(
      `UPDATE ctm.startup_tasks
          SET workspace_logical_id = $1,
              workspace_rel_path = $2
        WHERE ctm_session_id = $3`,
      [
        String(mapping.logicalId || mapping.logical_id || '').trim(),
        String(mapping.relPath || mapping.rel_path || '').trim(),
        id,
      ],
    );
    return res.rowCount || 0;
  },
  async repointStartupTaskWorkspace(pool, [sessionId, opts = {}]) {
    await pgEnsureHostedPrimarySchema(pool);
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const sets = [];
    const vals = [];
    const cwd = String(opts.cwd || opts.path || '').trim();
    const logicalId = String(opts.logicalId || opts.logical_id || '').trim();
    const relPath = String(opts.relPath || opts.rel_path || '').trim();
    if (cwd) { vals.push(cwd); sets.push(`cwd = $${vals.length}`); }
    if (logicalId) { vals.push(logicalId); sets.push(`workspace_logical_id = $${vals.length}`); }
    if (relPath) { vals.push(relPath); sets.push(`workspace_rel_path = $${vals.length}`); }
    if (!sets.length) return null;
    vals.push(id);
    await pool.query(`UPDATE ctm.startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = $${vals.length}`, vals);
    return HANDLERS.getStartupTask(pool, [id]);
  },
  async enqueueSyncOutbox(pool, [entry = {}, forcedSeq]) {
    await pgEnsureHostedPrimarySchema(pool);
    const sourceInstanceId = pgHostedToken(entry.sourceInstanceId || entry.source_instance_id || '', '');
    const entityType = pgHostedToken(entry.entityType || entry.entity_type || '', '');
    const entityId = String(entry.entityId || entry.entity_id || '').trim();
    const op = pgHostedToken(entry.op || entry.operation || 'upsert', 'upsert');
    if (!sourceInstanceId) throw new Error('source_instance_id required');
    if (!entityType) throw new Error('entity_type required');
    if (!entityId) throw new Error('entity_id required');
    const operationId = pgSyncOperationId({ ...entry, sourceInstanceId, entityType, entityId, op });
    const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : {};
    const originInstanceId = pgHostedToken(entry.originInstanceId || entry.origin_instance_id || payload.originInstanceId || payload.origin_instance_id || sourceInstanceId, sourceInstanceId);
    const ownerInstanceId = pgHostedToken(entry.currentOwnerInstanceId || entry.current_owner_instance_id || payload.currentOwnerInstanceId || payload.current_owner_instance_id || sourceInstanceId, sourceInstanceId);
    const payloadText = pgSyncPayloadText(payload);
    const contentGeneration = Math.max(0, Number(
      entry.contentGeneration ?? entry.content_generation
      ?? payload.contentGeneration ?? payload.content_generation
      ?? 0,
    ) || 0);
    const seq = Number.isFinite(Number(forcedSeq)) && Number(forcedSeq) > 0 ? Math.trunc(Number(forcedSeq)) : null;
    const createdAt = String(entry.createdAt || entry.created_at || new Date().toISOString()).trim();
    const cols = [
      'operation_id', 'source_instance_id', 'entity_type', 'entity_id', 'op', 'payload',
      'origin_instance_id', 'current_owner_instance_id', 'content_generation',
    ];
    const vals = [
      operationId, sourceInstanceId, entityType, entityId, op, payloadText,
      originInstanceId, ownerInstanceId, contentGeneration,
    ];
    if (seq != null) {
      cols.unshift('seq');
      vals.unshift(seq);
    }
    cols.push('created_at');
    vals.push(createdAt);
    const placeholders = vals.map((_, i) => `$${i + 1}`).join(',');
    return withPgTx(pool, async (client) => {
      await client.query(
        `INSERT INTO ctm.sync_outbox (${cols.join(', ')})
         VALUES (${placeholders})
         ON CONFLICT (operation_id) DO UPDATE SET
           source_instance_id = excluded.source_instance_id,
           entity_type = excluded.entity_type,
           entity_id = excluded.entity_id,
           op = excluded.op,
           payload = excluded.payload,
           origin_instance_id = excluded.origin_instance_id,
           current_owner_instance_id = excluded.current_owner_instance_id,
           content_generation = excluded.content_generation`,
        vals,
      );
      if (seq != null) {
        await client.query(
          `SELECT setval(
             pg_get_serial_sequence('ctm.sync_outbox', 'seq'),
             GREATEST((SELECT COALESCE(MAX(seq), 1) FROM ctm.sync_outbox), 1),
             true
           )`,
        );
      }
      await client.query(
        `INSERT INTO ctm.synced_entities (
           entity_type, entity_id, origin_instance_id, current_owner_instance_id, sync_status, updated_at
         )
         VALUES ($1,$2,$3,$4,$5,to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
         ON CONFLICT (entity_type, origin_instance_id, entity_id) DO UPDATE SET
           origin_instance_id = COALESCE(NULLIF(excluded.origin_instance_id, ''), synced_entities.origin_instance_id),
           current_owner_instance_id = COALESCE(NULLIF(excluded.current_owner_instance_id, ''), synced_entities.current_owner_instance_id),
           sync_status = excluded.sync_status,
           updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
        [entityType, entityId, originInstanceId, ownerInstanceId, op === 'delete' ? 'deleted' : 'pending'],
      );
      const { rows } = await client.query('SELECT * FROM ctm.sync_outbox WHERE operation_id = $1', [operationId]);
      return pgSyncOutboxRow(rows[0]);
    });
  },
  async listSyncOutbox(pool, [options = {}]) {
    await pgEnsureHostedPrimarySchema(pool);
    const afterSeq = Math.max(0, Number(options.afterSeq ?? options.after_seq ?? 0) || 0);
    const limit = Math.max(1, Math.min(1000, Number(options.limit || 100) || 100));
    const includeDelivered = !!(options.includeDelivered || options.include_delivered);
    const { rows } = includeDelivered
      ? await pool.query('SELECT * FROM ctm.sync_outbox WHERE seq > $1 ORDER BY seq LIMIT $2', [afterSeq, limit])
      : await pool.query("SELECT * FROM ctm.sync_outbox WHERE seq > $1 AND COALESCE(delivered_at, '') = '' ORDER BY seq LIMIT $2", [afterSeq, limit]);
    return rows.map(pgSyncOutboxRow);
  },
  async markSyncOutboxDeliveredThrough(pool, [seq, deliveredAt]) {
    await pgEnsureHostedPrimarySchema(pool);
    const maxSeq = Math.max(0, Number(seq || 0) || 0);
    if (!maxSeq) return 0;
    const ts = String(deliveredAt || '').trim();
    const res = await pool.query(
      `UPDATE ctm.sync_outbox
          SET delivered_at = COALESCE(NULLIF($2, ''), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
        WHERE seq <= $1 AND COALESCE(delivered_at, '') = ''`,
      [maxSeq, ts],
    );
    return res.rowCount || 0;
  },
  async applySyncEntries(pool, [options = {}]) {
    await pgEnsureHostedPrimarySchema(pool);
    const sourceInstanceId = pgHostedToken(options.sourceInstanceId || options.source_instance_id || '', '');
    const entries = Array.isArray(options.entries) ? [...options.entries] : [];
    if (!sourceInstanceId) throw new Error('source_instance_id required');
    const localInstanceId = await pgCurrentHostedInstanceId(pool);
    if (sourceInstanceId === localInstanceId && !options.allowSelfApply && !options.allow_self_apply) {
      throw new Error('sync_self_apply_rejected');
    }
    const results = [];
    if (options.enforceContinuity || options.enforce_continuity) {
      entries.sort((a, b) => (Number(a.seq || a.sync_seq || 0) || 0) - (Number(b.seq || b.sync_seq || 0) || 0));
      const hwm = await pool.query('SELECT last_seq FROM ctm.sync_hwm WHERE source_instance_id = $1', [sourceInstanceId]);
      const expectedSeq = (Number(hwm.rows[0]?.last_seq || 0) || 0) + 1;
      const firstNew = entries.find((raw) => (Number(raw.seq || raw.sync_seq || 0) || 0) >= expectedSeq);
      const actualSeq = Number(firstNew?.seq || firstNew?.sync_seq || 0) || 0;
      if (firstNew && actualSeq > expectedSeq) {
        await withPgTx(pool, (client) => pgRecordSyncPeerConflict(client, {
          sourceInstanceId,
          expectedSeq,
          actualSeq,
          reason: 'sync_gap',
          conflictKey: `sync_gap:${sourceInstanceId}:${expectedSeq}`,
          detail: `expected seq ${expectedSeq}, got ${actualSeq}`,
        }));
        return {
          ok: false,
          sourceInstanceId,
          source_instance_id: sourceInstanceId,
          applied: 0,
          skipped: entries.length,
          conflict: { reason: 'sync_gap', expectedSeq, actualSeq },
          results,
        };
      }
    }
    await withPgTx(pool, async (client) => {
      for (const raw of entries) {
        const seq = Math.max(0, Number(raw.seq || raw.sync_seq || 0) || 0);
        const embeddedSource = pgHostedToken(raw.sourceInstanceId || raw.source_instance_id || '', '');
        if (embeddedSource && embeddedSource !== sourceInstanceId) {
          results.push({ seq, operationId: '', applied: false, error: 'source_instance_mismatch' });
          continue;
        }
        const entityType = pgHostedToken(raw.entityType || raw.entity_type || '', '');
        const entityId = String(raw.entityId || raw.entity_id || '').trim();
        const op = pgHostedToken(raw.op || raw.operation || 'upsert', 'upsert');
        const operationId = pgSyncOperationId({ operationId: raw.operationId || raw.operation_id || `${sourceInstanceId}:${seq}:${entityType}:${entityId}:${op}` });
        const payload = pgParseSyncPayload(raw.payload);
        const originInstanceId = pgHostedToken(raw.originInstanceId || raw.origin_instance_id || payload.originInstanceId || payload.origin_instance_id || sourceInstanceId, sourceInstanceId);
        const ownerInstanceId = pgHostedToken(raw.currentOwnerInstanceId || raw.current_owner_instance_id || payload.currentOwnerInstanceId || payload.current_owner_instance_id || sourceInstanceId, sourceInstanceId);
        if (!seq || !entityType || !entityId) {
          results.push({ seq, operationId, applied: false, error: 'invalid_entry' });
          if (!seq) continue;
          await client.query(
            `INSERT INTO ctm.sync_applied (source_instance_id, operation_id, sync_seq, applied_at)
             VALUES ($1, $2, $3, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
             ON CONFLICT DO NOTHING`,
            [sourceInstanceId, operationId, seq],
          );
          await client.query(
            `INSERT INTO ctm.sync_hwm (source_instance_id, last_seq, updated_at)
             VALUES ($1, $2, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
             ON CONFLICT (source_instance_id) DO UPDATE SET
               last_seq = GREATEST(sync_hwm.last_seq, excluded.last_seq),
               updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
            [sourceInstanceId, seq],
          );
          continue;
        }
        const insert = await client.query(
          `INSERT INTO ctm.sync_applied (source_instance_id, operation_id, sync_seq, applied_at)
           VALUES ($1, $2, $3, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
           ON CONFLICT DO NOTHING`,
          [sourceInstanceId, operationId, seq],
        );
        const duplicate = (insert.rowCount || 0) === 0;
        let materialized = null;
        if (!duplicate) {
          materialized = await pgApplySyncSnapshotDomainEntry(client, {
            sourceInstanceId,
            seq,
            operationId,
            entityType,
            entityId,
            op,
            payload,
            originInstanceId,
            currentOwnerInstanceId: ownerInstanceId,
            localInstanceId,
          });
          await client.query(
            `INSERT INTO ctm.synced_entities (
               entity_type, entity_id, origin_instance_id, current_owner_instance_id, sync_status, updated_at
             )
             VALUES ($1,$2,$3,$4,$5,to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
             ON CONFLICT (entity_type, origin_instance_id, entity_id) DO UPDATE SET
               origin_instance_id = COALESCE(NULLIF(excluded.origin_instance_id, ''), synced_entities.origin_instance_id),
               current_owner_instance_id = excluded.current_owner_instance_id,
               sync_status = excluded.sync_status,
               updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
            [entityType, entityId, originInstanceId, ownerInstanceId, op === 'delete' ? 'deleted' : 'synced'],
          );
        }
        await client.query(
          `INSERT INTO ctm.sync_hwm (source_instance_id, last_seq, updated_at)
           VALUES ($1, $2, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
           ON CONFLICT (source_instance_id) DO UPDATE SET
             last_seq = GREATEST(sync_hwm.last_seq, excluded.last_seq),
             updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
          [sourceInstanceId, seq],
        );
        results.push({ seq, operationId, entityType, entityId, applied: !duplicate, duplicate, ...(materialized || {}) });
      }
    });
    const applied = results.filter((row) => row.applied).length;
    return { ok: true, sourceInstanceId, source_instance_id: sourceInstanceId, applied, skipped: results.length - applied, results };
  },
  async applySyncSnapshot(pool, [options = {}]) {
    await pgEnsureHostedPrimarySchema(pool);
    const sourceInstanceId = pgHostedToken(options.sourceInstanceId || options.source_instance_id || '', '');
    if (!sourceInstanceId) throw new Error('source_instance_id required');
    const localInstanceId = await pgCurrentHostedInstanceId(pool);
    if (sourceInstanceId === localInstanceId && !options.allowSelfApply && !options.allow_self_apply) {
      throw new Error('sync_self_apply_rejected');
    }
    const resetHwmTo = Math.max(0, Number(
      options.resetHwmTo ?? options.reset_hwm_to ?? options.snapshotSeq ?? options.snapshot_seq ?? 0,
    ) || 0);
    const snapshotEntries = Array.isArray(options.entries) ? options.entries : [];
    const results = [];
    await withPgTx(pool, async (client) => {
      for (const raw of snapshotEntries) {
        const embeddedSource = pgHostedToken(raw.sourceInstanceId || raw.source_instance_id || '', '');
        if (embeddedSource && embeddedSource !== sourceInstanceId) {
          results.push({
            entityType: raw.entityType || raw.entity_type || '',
            entityId: raw.entityId || raw.entity_id || '',
            applied: false,
            error: 'source_instance_mismatch',
          });
          continue;
        }
        const entityType = pgHostedToken(raw.entityType || raw.entity_type || '', '');
        const entityId = String(raw.entityId || raw.entity_id || '').trim();
        const op = pgHostedToken(raw.op || raw.operation || 'upsert', 'upsert');
        const payload = pgParseSyncPayload(raw.payload);
        const originInstanceId = pgHostedToken(
          raw.originInstanceId || raw.origin_instance_id || payload.originInstanceId || payload.origin_instance_id || sourceInstanceId,
          sourceInstanceId,
        );
        const ownerInstanceId = pgHostedToken(
          raw.currentOwnerInstanceId || raw.current_owner_instance_id || payload.currentOwnerInstanceId || payload.current_owner_instance_id || sourceInstanceId,
          sourceInstanceId,
        );
        if (!entityType || !entityId) {
          results.push({ entityType, entityId, applied: false, error: 'invalid_snapshot_entry' });
          continue;
        }
        const operationId = pgSyncOperationId({
          operationId: raw.operationId || raw.operation_id || `snapshot:${sourceInstanceId}:${resetHwmTo}:${entityType}:${entityId}:${op}`,
        });
        const insert = await client.query(
          `INSERT INTO ctm.sync_applied (source_instance_id, operation_id, sync_seq, applied_at)
           VALUES ($1, $2, $3, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
           ON CONFLICT DO NOTHING`,
          [sourceInstanceId, operationId, resetHwmTo],
        );
        const duplicate = (insert.rowCount || 0) === 0;
        let materialized = null;
        if (!duplicate) {
          materialized = await pgApplySyncSnapshotDomainEntry(client, {
            sourceInstanceId,
            seq: resetHwmTo,
            operationId,
            entityType,
            entityId,
            op,
            payload,
            originInstanceId,
            currentOwnerInstanceId: ownerInstanceId,
          });
          await client.query(
            `INSERT INTO ctm.synced_entities (
               entity_type, entity_id, origin_instance_id, current_owner_instance_id, sync_status, updated_at
             )
             VALUES ($1,$2,$3,$4,$5,to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
             ON CONFLICT (entity_type, origin_instance_id, entity_id) DO UPDATE SET
               origin_instance_id = COALESCE(NULLIF(excluded.origin_instance_id, ''), synced_entities.origin_instance_id),
               current_owner_instance_id = excluded.current_owner_instance_id,
               sync_status = excluded.sync_status,
               updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
            [entityType, entityId, originInstanceId, ownerInstanceId, op === 'delete' ? 'deleted' : 'synced'],
          );
        }
        results.push({ operationId, entityType, entityId, applied: !duplicate, duplicate, ...(materialized || {}) });
      }
      if (resetHwmTo > 0) {
        await client.query(
          `INSERT INTO ctm.sync_hwm (source_instance_id, last_seq, updated_at)
           VALUES ($1, $2, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
           ON CONFLICT (source_instance_id) DO UPDATE SET
             last_seq = GREATEST(ctm.sync_hwm.last_seq, excluded.last_seq),
             updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
          [sourceInstanceId, resetHwmTo],
        );
      }
      await client.query(
        `UPDATE ctm.sync_peer_conflicts
            SET status = 'resolved', resolved_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
                last_seen_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
          WHERE source_instance_id = $1 AND status = 'open'`,
        [sourceInstanceId],
      );
    });
    const applied = results.filter((row) => row.applied).length;
    return {
      ok: true,
      sourceInstanceId,
      source_instance_id: sourceInstanceId,
      applied,
      skipped: results.length - applied,
      results,
      resetHwmTo,
      reset_hwm_to: resetHwmTo,
    };
  },
  async reviveStartupTask(pool, [sessionId]) {
    await pgEnsureHostedPrimarySchema(pool);
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const row = (await pool.query('SELECT * FROM ctm.startup_tasks WHERE ctm_session_id = $1', [id])).rows[0];
    if (!row) return null;
    const res = await pool.query(
      `UPDATE ctm.startup_tasks
          SET status = 'running',
              parked_at = '',
              park_reason = '',
              last_heartbeat = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
        WHERE ctm_session_id = $1`,
      [id],
    );
    if (!res.rowCount) return shapeStartupTaskRow(row);
    return HANDLERS.getStartupTask(pool, [id]);
  },

  // CTM ctm.settings
  async getSetting(pool, [key, defaultValue]) {
    const { rows } = await pool.query('SELECT value FROM ctm.settings WHERE key = $1', [key]);
    return rows.length ? JSON.parse(rows[0].value) : defaultValue;
  },
  async getSettingsByPrefix(pool, [prefix]) {
    const { rows } = await pool.query(
      'SELECT key, value FROM ctm.settings WHERE key LIKE $1 ORDER BY key ASC',
      [`${prefix || ''}%`],
    );
    return rows.map((row) => ({ key: row.key, value: JSON.parse(row.value) }));
  },
  async setSetting(pool, [key, value]) {
    await pool.query(
      `INSERT INTO ctm.settings (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, JSON.stringify(value)],
    );
    return undefined; // db.js setSetting returns undefined
  },

  // CTM prompts
  async createPrompt(pool, [input = {}, forcedId]) {
    return withPgTx(pool, async (client) => {
      const title = input.title;
      const content = input.content || '';
      if (input.parent_id) {
        const target = await client.query('SELECT parent_id::int AS parent_id FROM ctm.prompts WHERE id = $1', [input.parent_id]);
        if (target.rows[0] && target.rows[0].parent_id) throw new Error('Cannot nest more than 1 level deep');
      }
      const tags = promptJson(input.tags, []);
      const domainTags = JSON.stringify(input.domain_tags || classifyPromptDomain(title, content));
      const cols = [
        'title', 'content', 'content_html', 'folder_id', 'context_type', 'tags',
        'is_template', 'template_vars', 'starred', 'parent_id', 'domain_tags',
      ];
      const params = [
        title,
        content,
        input.content_html || '',
        input.folder_id || null,
        input.context_type || 'general',
        tags,
        input.is_template ? 1 : 0,
        promptJson(input.template_vars, []),
        input.starred ? 1 : 0,
        input.parent_id || null,
        domainTags,
      ];
      if (forcedId != null) {
        cols.unshift('id');
        params.unshift(Number(forcedId));
      }
      const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
      const { rows } = await client.query(
        `INSERT INTO ctm.prompts (${cols.join(', ')})
         VALUES (${placeholders})
         ON CONFLICT (id) DO UPDATE SET
           title = excluded.title,
           content = excluded.content,
           content_html = excluded.content_html,
           folder_id = excluded.folder_id,
           context_type = excluded.context_type,
           tags = excluded.tags,
           is_template = excluded.is_template,
           template_vars = excluded.template_vars,
           starred = excluded.starred,
           parent_id = excluded.parent_id,
           domain_tags = excluded.domain_tags,
           updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
         RETURNING id::int AS id`,
        params,
      );
      const newId = rows[0].id;
      await client.query(
        `INSERT INTO ctm.prompt_versions (prompt_id, version, title, content, content_html, tags, message)
         VALUES ($1, 1, $2, $3, $4, $5, 'Initial version')
         ON CONFLICT DO NOTHING`,
        [newId, title, content, input.content_html || '', tags],
      );
      return newId;
    });
  },

  async updatePrompt(pool, [id, patch = {}]) {
    return withPgTx(pool, async (client) => {
      const current = await client.query(`SELECT ${promptSelect('p')} FROM ctm.prompts p WHERE p.id = $1`, [id]);
      const existing = current.rows[0];
      if (!existing) throw new Error('Prompt not found');
      if (patch.parent_id !== undefined && patch.parent_id !== existing.parent_id && patch.parent_id) {
        const target = await client.query('SELECT parent_id::int AS parent_id FROM ctm.prompts WHERE id = $1', [patch.parent_id]);
        if (target.rows[0] && target.rows[0].parent_id) throw new Error('Cannot nest more than 1 level deep');
      }
      const finalTitle = patch.title ?? existing.title;
      const finalContent = patch.content ?? existing.content;
      const finalTags = patch.tags ? JSON.stringify(patch.tags) : existing.tags;
      let finalDomainTags;
      if (patch.domain_tags) {
        finalDomainTags = JSON.stringify(patch.domain_tags);
      } else if (patch.content !== undefined && patch.content !== existing.content) {
        finalDomainTags = JSON.stringify(classifyPromptDomain(finalTitle, finalContent));
      } else {
        finalDomainTags = existing.domain_tags || '[]';
      }
      const finalContentHtml = patch.content_html ?? existing.content_html;
      await client.query(
        `UPDATE ctm.prompts
            SET title = $1,
                content = $2,
                content_html = $3,
                folder_id = $4,
                context_type = $5,
                tags = $6,
                is_template = $7,
                template_vars = $8,
                starred = $9,
                pinned = $10,
                sort_order = $11,
                parent_id = $12,
                lifecycle_status = $13,
                domain_tags = $14,
                updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
          WHERE id = $15`,
        [
          finalTitle,
          finalContent,
          finalContentHtml,
          patch.folder_id !== undefined ? patch.folder_id : existing.folder_id,
          patch.context_type ?? existing.context_type,
          finalTags,
          patch.is_template !== undefined ? (patch.is_template ? 1 : 0) : existing.is_template,
          patch.template_vars ? JSON.stringify(patch.template_vars) : existing.template_vars,
          patch.starred !== undefined ? (patch.starred ? 1 : 0) : existing.starred,
          patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (existing.pinned || 0),
          patch.sort_order !== undefined ? patch.sort_order : (existing.sort_order || 0),
          patch.parent_id !== undefined ? patch.parent_id : (existing.parent_id || null),
          patch.lifecycle_status ?? (existing.lifecycle_status || 'draft'),
          finalDomainTags,
          id,
        ],
      );
      const last = await client.query('SELECT COALESCE(MAX(version), 0)::int AS v FROM ctm.prompt_versions WHERE prompt_id = $1', [id]);
      await client.query(
        `INSERT INTO ctm.prompt_versions (prompt_id, version, title, content, content_html, tags, message)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, (last.rows[0].v || 0) + 1, finalTitle, finalContent, finalContentHtml, finalTags, patch.version_message || ''],
      );
      return undefined;
    });
  },

  async getPrompt(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${promptSelect('p')},
              (SELECT COUNT(*)::int FROM ctm.prompts c WHERE c.parent_id = p.id) AS child_count
         FROM ctm.prompts p
        WHERE p.id = $1`,
      [id],
    );
    return rows[0];
  },

  async listPrompts(pool, [filter = {}]) {
    let sql = `SELECT ${promptSelect('p')},
                      (SELECT COUNT(*)::int FROM ctm.prompts c WHERE c.parent_id = p.id) AS child_count,
                      (SELECT COUNT(*)::int FROM ctm.prompt_usage u WHERE u.prompt_id = p.id) AS use_count,
                      (SELECT MAX(v.version)::int FROM ctm.prompt_versions v WHERE v.prompt_id = p.id) AS version
                 FROM ctm.prompts p
                WHERE 1=1`;
    const params = [];
    if (!filter.search && !filter.include_children) sql += ' AND p.parent_id IS NULL';
    if (filter.folder_id !== undefined) { params.push(filter.folder_id); sql += ` AND p.folder_id = $${params.length}`; }
    if (filter.context_type) { params.push(filter.context_type); sql += ` AND p.context_type = $${params.length}`; }
    if (filter.lifecycle_status) {
      params.push(filter.lifecycle_status, filter.lifecycle_status);
      sql += ` AND (p.lifecycle_status = $${params.length - 1} OR ($${params.length} = 'draft' AND p.lifecycle_status IS NULL))`;
    }
    if (filter.starred) sql += ' AND p.starred = 1';
    if (filter.search) {
      const q = `%${filter.search}%`;
      params.push(q, q, q);
      sql += ` AND (p.title ILIKE $${params.length - 2} OR p.content ILIKE $${params.length - 1} OR p.tags ILIKE $${params.length})`;
    }
    sql += ' ORDER BY p.pinned DESC, p.sort_order ASC, p.updated_at DESC';
    const limit = boundedLimit(filter.limit);
    if (limit) { params.push(limit); sql += ` LIMIT $${params.length}`; }
    const offset = Number(filter.offset);
    if (Number.isFinite(offset) && offset > 0) { params.push(Math.trunc(offset)); sql += ` OFFSET $${params.length}`; }
    const { rows } = await pool.query(sql, params);
    return rows;
  },

  async listChildPrompts(pool, [parentId]) {
    const { rows } = await pool.query(
      `SELECT ${promptSelect('p')}
         FROM ctm.prompts p
        WHERE p.parent_id = $1
        ORDER BY p.sort_order ASC, p.updated_at DESC`,
      [parentId],
    );
    return rows;
  },

  async setPromptParent(pool, [id, parentId]) {
    if (parentId === id) throw new Error('Cannot parent to self');
    if (parentId) {
      const target = await pool.query('SELECT parent_id::int AS parent_id FROM ctm.prompts WHERE id = $1', [parentId]);
      if (target.rows[0] && target.rows[0].parent_id) throw new Error('Cannot nest more than 1 level deep');
      const childCount = await pool.query('SELECT COUNT(*)::int AS n FROM ctm.prompts WHERE parent_id = $1', [id]);
      if ((childCount.rows[0].n || 0) > 0) throw new Error('Cannot nest a group inside another group');
    }
    await pool.query(
      "UPDATE ctm.prompts SET parent_id = $1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE id = $2",
      [parentId || null, id],
    );
    return undefined;
  },

  async deletePrompt(pool, [id]) {
    return withPgTx(pool, async (client) => {
      await client.query('DELETE FROM ctm.prompt_versions WHERE prompt_id IN (SELECT id FROM ctm.prompts WHERE parent_id = $1) OR prompt_id = $1', [id]);
      await client.query('DELETE FROM ctm.prompt_usage WHERE prompt_id IN (SELECT id FROM ctm.prompts WHERE parent_id = $1) OR prompt_id = $1', [id]);
      await client.query('DELETE FROM ctm.prompts WHERE parent_id = $1', [id]);
      await client.query('DELETE FROM ctm.prompts WHERE id = $1', [id]);
      return undefined;
    });
  },

  async reorderPrompts(pool, [orderedIds = []]) {
    return withPgTx(pool, async (client) => {
      for (let i = 0; i < orderedIds.length; i++) {
        await client.query('UPDATE ctm.prompts SET sort_order = $1 WHERE id = $2', [i, orderedIds[i]]);
      }
      return undefined;
    });
  },

  async getPromptVersions(pool, [promptId]) {
    const { rows } = await pool.query(
      `SELECT ${promptVersionSelect('v')}
         FROM ctm.prompt_versions v
        WHERE v.prompt_id = $1
        ORDER BY v.version DESC`,
      [promptId],
    );
    return rows;
  },

  async restorePromptVersion(pool, [promptId, versionId]) {
    const { rows } = await pool.query(
      `SELECT ${promptVersionSelect('v')}
         FROM ctm.prompt_versions v
        WHERE v.id = $1 AND v.prompt_id = $2`,
      [versionId, promptId],
    );
    const version = rows[0];
    if (!version) throw new Error('Version not found');
    await HANDLERS.updatePrompt(pool, [promptId, {
      title: version.title,
      content: version.content,
      content_html: version.content_html,
      tags: JSON.parse(version.tags || '[]'),
      version_message: `Restored from v${version.version}`,
    }]);
    return undefined;
  },

  async createFolder(pool, [input = {}, forcedId]) {
    const cols = ['name', 'parent_id', 'color'];
    const params = [input.name, input.parent_id || null, input.color || '#7aa2f7'];
    if (forcedId != null) {
      cols.unshift('id');
      params.unshift(Number(forcedId));
    }
    const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
    const { rows } = await pool.query(
      `INSERT INTO ctm.folders (${cols.join(', ')})
       VALUES (${placeholders})
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name,
         parent_id = excluded.parent_id,
         color = excluded.color
       RETURNING id::int AS id`,
      params,
    );
    return rows[0].id;
  },

  async listFolders(pool) {
    const { rows } = await pool.query(
      `SELECT ${folderSelect('f')}
         FROM ctm.folders f
        ORDER BY f.sort_order, f.name`,
      [],
    );
    return rows;
  },

  async updateFolder(pool, [id, patch = {}]) {
    const { rows } = await pool.query(`SELECT ${folderSelect('f')} FROM ctm.folders f WHERE f.id = $1`, [id]);
    const existing = rows[0];
    if (!existing) throw new Error('Folder not found');
    await pool.query(
      `UPDATE ctm.folders
          SET name = $1,
              parent_id = $2,
              color = $3,
              sort_order = $4
        WHERE id = $5`,
      [
        patch.name ?? existing.name,
        patch.parent_id !== undefined ? patch.parent_id : existing.parent_id,
        patch.color ?? existing.color,
        patch.sort_order ?? existing.sort_order,
        id,
      ],
    );
    return undefined;
  },

  async deleteFolder(pool, [id]) {
    await pool.query('DELETE FROM ctm.folders WHERE id = $1', [id]);
    return undefined;
  },

  async reorderFolders(pool, [orderedIds = []]) {
    return withPgTx(pool, async (client) => {
      for (let i = 0; i < orderedIds.length; i++) {
        await client.query('UPDATE ctm.folders SET sort_order = $1 WHERE id = $2', [i, orderedIds[i]]);
      }
      return undefined;
    });
  },

  async createTemplate(pool, [input = {}, forcedId]) {
    const cols = ['name', 'description', 'content', 'content_html', 'variables', 'category'];
    const params = [
      input.name,
      input.description || '',
      input.content || '',
      input.content_html || '',
      JSON.stringify(input.variables || []),
      input.category || 'general',
    ];
    if (forcedId != null) {
      cols.unshift('id');
      params.unshift(Number(forcedId));
    }
    const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
    const { rows } = await pool.query(
      `INSERT INTO ctm.templates (${cols.join(', ')})
       VALUES (${placeholders})
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         content = excluded.content,
         content_html = excluded.content_html,
         variables = excluded.variables,
         category = excluded.category
       RETURNING id::int AS id`,
      params,
    );
    return rows[0].id;
  },

  async listTemplates(pool) {
    const { rows } = await pool.query(
      `SELECT ${templateSelect('t')}
         FROM ctm.templates t
        ORDER BY t.category, t.name`,
      [],
    );
    return rows;
  },

  async getTemplate(pool, [id]) {
    const { rows } = await pool.query(`SELECT ${templateSelect('t')} FROM ctm.templates t WHERE t.id = $1`, [id]);
    return rows[0];
  },

  async deleteTemplate(pool, [id]) {
    await pool.query('DELETE FROM ctm.templates WHERE id = $1', [id]);
    return undefined;
  },

  async trackPromptUsage(pool, [input = {}]) {
    await pool.query(
      `INSERT INTO ctm.prompt_usage (prompt_id, session_id, result, effectiveness_score)
       VALUES ($1, $2, $3, $4)`,
      [input.prompt_id, input.session_id || '', input.result || '', input.effectiveness_score || null],
    );
    return undefined;
  },

  async getPromptUsageStats(pool, [promptId]) {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS use_count,
              AVG(effectiveness_score)::float8 AS avg_score,
              MAX(used_at) AS last_used
         FROM ctm.prompt_usage
        WHERE prompt_id = $1`,
      [promptId],
    );
    return rows[0];
  },

  async createChain(pool, [input = {}, forcedId]) {
    const cols = ['name', 'description'];
    const params = [input.name, input.description || ''];
    if (forcedId != null) {
      cols.unshift('id');
      params.unshift(Number(forcedId));
    }
    const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
    const { rows } = await pool.query(
      `INSERT INTO ctm.chains (${cols.join(', ')})
       VALUES (${placeholders})
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
       RETURNING id::int AS id`,
      params,
    );
    return rows[0].id;
  },

  async getChain(pool, [id]) {
    const { rows } = await pool.query(`SELECT ${chainSelect('c')} FROM ctm.chains c WHERE c.id = $1`, [id]);
    const chain = rows[0];
    if (!chain) return null;
    const nodes = await pool.query(
      `SELECT ${chainNodeSelect('n')}
         FROM ctm.chain_nodes n
        WHERE n.chain_id = $1
        ORDER BY n.sort_order`,
      [id],
    );
    const edges = await pool.query(
      `SELECT ${chainEdgeSelect('e')}
         FROM ctm.chain_edges e
        WHERE e.chain_id = $1`,
      [id],
    );
    chain.nodes = nodes.rows;
    chain.edges = edges.rows;
    return chain;
  },

  async listChains(pool) {
    const { rows } = await pool.query(`SELECT ${chainSelect('c')} FROM ctm.chains c ORDER BY c.updated_at DESC`);
    return rows;
  },

  async updateChain(pool, [id, input = {}]) {
    const nodes = Array.isArray(input.nodes) ? input.nodes.map((node) => ({
      id: node.id == null ? null : Number(node.id),
      prompt_id: node.prompt_id || null,
      node_type: node.node_type || 'prompt',
      position_x: node.position_x || 0,
      position_y: node.position_y || 0,
      config: JSON.stringify(node.config || {}),
      sort_order: node.sort_order || 0,
    })) : [];
    const edges = Array.isArray(input.edges) ? input.edges.map((edge) => ({
      id: edge.id == null ? null : Number(edge.id),
      from_node_id: edge.from_node_id,
      to_node_id: edge.to_node_id,
      condition: edge.condition || '',
      label: edge.label || '',
    })) : [];
    const [summary] = await runSingle(
      pool,
      `WITH node_input AS (
         SELECT *
           FROM jsonb_to_recordset($5::jsonb) AS n(
             id bigint,
             prompt_id bigint,
             node_type text,
             position_x double precision,
             position_y double precision,
             config text,
             sort_order integer
           )
       ), edge_input AS (
         SELECT *
           FROM jsonb_to_recordset($7::jsonb) AS e(
             id bigint,
             from_node_id bigint,
             to_node_id bigint,
             condition text,
             label text
           )
       ), input_validity AS (
         SELECT NOT EXISTS (
                  SELECT 1
                    FROM node_input incoming
                    JOIN ctm.chain_nodes existing ON existing.id = incoming.id
                   WHERE existing.chain_id <> $1
                )
                AND NOT EXISTS (
                  SELECT 1
                    FROM edge_input incoming
                    JOIN ctm.chain_edges existing ON existing.id = incoming.id
                   WHERE existing.chain_id <> $1
                ) AS ok
       ), updated_chain AS (
         UPDATE ctm.chains
            SET name = $2,
                description = $3,
                updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
          WHERE id = $1
            AND (SELECT ok FROM input_validity)
          RETURNING id
       ), deleted_nodes AS (
         DELETE FROM ctm.chain_nodes existing
          WHERE $4::boolean
            AND (SELECT ok FROM input_validity)
            AND existing.chain_id = $1
            AND NOT EXISTS (
              SELECT 1 FROM node_input incoming WHERE incoming.id = existing.id
            )
          RETURNING existing.id
       ), upserted_nodes AS (
         INSERT INTO ctm.chain_nodes
           (id, chain_id, prompt_id, node_type, position_x, position_y, config, sort_order)
         SELECT COALESCE(n.id, nextval('ctm.chain_nodes_id_seq')),
                $1, n.prompt_id, n.node_type, n.position_x, n.position_y, n.config, n.sort_order
           FROM node_input n
          WHERE $4::boolean
            AND (SELECT ok FROM input_validity)
         ON CONFLICT (id) DO UPDATE SET
           prompt_id = excluded.prompt_id,
           node_type = excluded.node_type,
           position_x = excluded.position_x,
           position_y = excluded.position_y,
           config = excluded.config,
           sort_order = excluded.sort_order
         WHERE ctm.chain_nodes.chain_id = excluded.chain_id
         RETURNING id
       ), deleted_edges AS (
         DELETE FROM ctm.chain_edges existing
          WHERE $6::boolean
            AND (SELECT ok FROM input_validity)
            AND existing.chain_id = $1
            AND NOT EXISTS (
              SELECT 1 FROM edge_input incoming WHERE incoming.id = existing.id
            )
          RETURNING existing.id
       ), upserted_edges AS (
         INSERT INTO ctm.chain_edges
           (id, chain_id, from_node_id, to_node_id, condition, label)
         SELECT COALESCE(e.id, nextval('ctm.chain_edges_id_seq')),
                $1, e.from_node_id, e.to_node_id, e.condition, e.label
           FROM edge_input e
          WHERE $6::boolean
            AND (SELECT ok FROM input_validity)
         ON CONFLICT (id) DO UPDATE SET
           from_node_id = excluded.from_node_id,
           to_node_id = excluded.to_node_id,
           condition = excluded.condition,
           label = excluded.label
         WHERE ctm.chain_edges.chain_id = excluded.chain_id
         RETURNING id
       )
       SELECT (SELECT ok FROM input_validity) AS input_valid,
              (SELECT count(*) FROM updated_chain) AS chains_updated,
              (SELECT count(*) FROM deleted_nodes) AS nodes_deleted,
              (SELECT count(*) FROM upserted_nodes) AS nodes_upserted,
              (SELECT count(*) FROM deleted_edges) AS edges_deleted,
              (SELECT count(*) FROM upserted_edges) AS edges_upserted`,
      [
        id,
        input.name,
        input.description || '',
        Array.isArray(input.nodes),
        JSON.stringify(nodes),
        Array.isArray(input.edges),
        JSON.stringify(edges),
      ],
    );
    if (summary && summary.input_valid === false) {
      throw new Error('Chain node or edge id belongs to another chain');
    }
    return undefined;
  },

  async deleteChain(pool, [id]) {
    return withPgTx(pool, async (client) => {
      await client.query('DELETE FROM ctm.chain_edges WHERE chain_id = $1', [id]);
      await client.query('DELETE FROM ctm.chain_nodes WHERE chain_id = $1', [id]);
      await client.query('DELETE FROM ctm.chains WHERE id = $1', [id]);
      return undefined;
    });
  },

  async listPermRules(pool, [filter = {}]) {
    const params = [];
    let sql = `SELECT ${permRuleSelect('r')} FROM ctm.perm_rules r WHERE 1=1`;
    if (filter.project) { params.push(filter.project); sql += ` AND r.project = $${params.length}`; }
    if (filter.listType) { params.push(filter.listType); sql += ` AND r.list_type = $${params.length}`; }
    sql += ' ORDER BY r.project, r.rule';
    const { rows } = await pool.query(sql, params);
    return rows;
  },

  async addPermRule(pool, [input = {}]) {
    await pool.query(
      `INSERT INTO ctm.perm_rules (rule, list_type, scope, project, exceptions)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (rule, list_type, project) DO NOTHING`,
      [
        input.rule,
        input.listType || 'allow',
        input.scope || 'global',
        input.project || '__global__',
        Array.isArray(input.exceptions) && input.exceptions.length ? JSON.stringify(input.exceptions) : null,
      ],
    );
    return undefined;
  },

  async removePermRule(pool, [input = {}]) {
    await pool.query(
      'DELETE FROM ctm.perm_rules WHERE rule = $1 AND list_type = $2 AND project = $3',
      [input.rule, input.listType || 'allow', input.project || '__global__'],
    );
    return undefined;
  },

  async setPermRuleExceptions(pool, [input = {}]) {
    const json = Array.isArray(input.exceptions) && input.exceptions.length ? JSON.stringify(input.exceptions) : null;
    const result = await pool.query(
      'UPDATE ctm.perm_rules SET exceptions = $1 WHERE rule = $2 AND list_type = $3 AND project = $4',
      [json, input.rule, input.listType || 'deny', input.project || '__global__'],
    );
    return result.rowCount || 0;
  },

// @a4-epilogue-begin
}), {
  keys: [
    'getHostedSyncSchemaStatus', 'listHostedWorkspaceBindings', 'upsertHostedWorkspaceBinding',
    'seedHostedWorkspaceBindings', 'updateStartupTaskWorkspaceMapping', 'repointStartupTaskWorkspace',
    'enqueueSyncOutbox', 'listSyncOutbox', 'markSyncOutboxDeliveredThrough', 'applySyncEntries',
    'applySyncSnapshot', 'reviveStartupTask', 'getSetting', 'getSettingsByPrefix', 'setSetting', 'createPrompt',
    'updatePrompt', 'getPrompt', 'listPrompts', 'listChildPrompts', 'setPromptParent', 'deletePrompt',
    'reorderPrompts', 'getPromptVersions', 'restorePromptVersion', 'createFolder', 'listFolders',
    'updateFolder', 'deleteFolder', 'reorderFolders', 'createTemplate', 'listTemplates', 'getTemplate',
    'deleteTemplate', 'trackPromptUsage', 'getPromptUsageStats', 'createChain', 'getChain', 'listChains',
    'updateChain', 'deleteChain', 'listPermRules', 'addPermRule', 'removePermRule', 'setPermRuleExceptions',
  ],
});
}; // @a4-epilogue-end

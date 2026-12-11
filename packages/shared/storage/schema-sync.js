'use strict';

const fs = require('fs');

// The
// automatic schema port is a PUBLIC runtime owner now (./schema-port.js). It used to be
// reachable only through the excluded ./dev/ tree, behind a repository-relative fallback
// that resolved OUTSIDE a released payload -- so the first shadow schema sync in a payload
// threw "schema-port unavailable". The sibling ./schema-port.js ships in this one
// packages/shared/storage layout (memda now requires it directly, no memda/shared/storage
// twin), so one direct require covers every caller.
const schemaPort = require('./schema-port');

function qIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function warn(logger, message) {
  try {
    const sink = logger && typeof logger.warn === 'function' ? logger : console;
    sink.warn(message);
  } catch {
    /* schema sync must never fail because logging failed */
  }
}

function resolveIdentity(sourceIdentity) {
  const raw = typeof sourceIdentity === 'function' ? sourceIdentity() : sourceIdentity;
  if (!raw) return null;
  const schema = raw.schema || raw.schemaName;
  const sqlitePath = raw.sqlitePath || raw.sqlite_path || null;
  if (!schema || !sqlitePath) return null;
  if (!['ctm', 'memda'].includes(String(schema))) {
    throw new Error(`shadow schema sync does not support schema ${schema}`);
  }
  return { schema: String(schema), sqlitePath: String(sqlitePath) };
}

async function existingColumns(pool, schema, table) {
  const { rows } = await pool.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2`,
    [schema, table],
  );
  return new Set(rows.map((row) => row.column_name));
}

function tableExistsFromColumns(cols) {
  return cols && cols.size > 0;
}

async function syncTable(pool, schema, tableMeta, helpers) {
  const { ddlForTable, mapType } = helpers;
  const report = { table: `${schema}.${tableMeta.name}`, created: false, columnsAdded: [] };
  await pool.query(`CREATE SCHEMA IF NOT EXISTS ${qIdent(schema)}`);
  let cols = await existingColumns(pool, schema, tableMeta.name);
  if (!tableExistsFromColumns(cols)) {
    await pool.query(ddlForTable(schema, tableMeta));
    report.created = true;
    cols = await existingColumns(pool, schema, tableMeta.name);
  }

  for (const col of tableMeta.cols || []) {
    if (!col || !col.name || cols.has(col.name)) continue;
    // Existing tables may already contain rows. Additive sync deliberately
    // avoids auto-adding NOT NULL constraints or type changes; handlers supply
    // explicit values where they require stronger invariants.
    await pool.query(
      `ALTER TABLE ${qIdent(schema)}.${qIdent(tableMeta.name)}
         ADD COLUMN IF NOT EXISTS ${qIdent(col.name)} ${mapType(col.type)}`,
    );
    report.columnsAdded.push(col.name);
  }
  return report;
}

async function resurrectSchemaDeadOutbox(pool) {
  try {
    const { rows } = await pool.query(`
      UPDATE storage.shadow_outbox
         SET status = 'error',
             attempts = 0,
             next_attempt_at = now(),
             detail = COALESCE(detail, '{}'::jsonb)
               || jsonb_build_object('schemaSyncResurrected', true, 'schemaSyncResurrectedAt', now()),
             updated_at = now()
       WHERE status = 'dead'
         AND (
           COALESCE(error, '') ILIKE '%does not exist%'
           OR COALESCE(detail::text, '') ILIKE '%does not exist%'
           OR COALESCE(error, '') ILIKE '%undefined_table%'
           OR COALESCE(error, '') ILIKE '%undefined_column%'
         )
       RETURNING id::bigint AS id`);
    return rows.length;
  } catch (e) {
    if (e && e.code === '42P01') return 0;
    throw e;
  }
}

async function backfillConversationSourceAliases(pool, schema) {
  if (schema !== 'memda') return 0;
  try {
    const turns = await pool.query(`
      INSERT INTO memda.conversation_item_sources
        (session_id, source_message_id, item_type, item_id, source_role, source_ordinal,
         payload_hash, created_at)
      SELECT t.session_id,
             COALESCE(NULLIF(BTRIM(t.source_message_id), ''),
                      SUBSTRING(e.source_key FROM 14)),
             'turn', t.id, 'user', (t.turn_seq - 1) * 1000000, '',
             to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
        FROM memda.conversation_turns t
        LEFT JOIN memda.conversation_events e
          ON e.session_id = t.session_id AND e.entity_type = 'turn' AND e.entity_id = t.id
         AND e.source_key LIKE 'chat-message:%'
       WHERE COALESCE(NULLIF(BTRIM(t.source_message_id), ''),
                      SUBSTRING(e.source_key FROM 14)) IS NOT NULL
      ON CONFLICT (session_id, source_message_id) DO NOTHING`);
    const attempts = await pool.query(`
      INSERT INTO memda.conversation_item_sources
        (session_id, source_message_id, item_type, item_id, source_role, source_ordinal,
         payload_hash, created_at)
      SELECT a.session_id,
             COALESCE(NULLIF(BTRIM(a.source_message_id), ''),
                      SUBSTRING(e.source_key FROM 14)),
             'attempt', a.id, 'assistant',
             (t.turn_seq - 1) * 1000000 + a.attempt_no, '',
             to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
        FROM memda.conversation_attempts a
        JOIN memda.conversation_turns t ON t.id = a.turn_id
        LEFT JOIN memda.conversation_events e
          ON e.session_id = a.session_id AND e.entity_type = 'attempt' AND e.entity_id = a.id
         AND e.source_key LIKE 'chat-message:%'
       WHERE COALESCE(NULLIF(BTRIM(a.source_message_id), ''),
                      SUBSTRING(e.source_key FROM 14)) IS NOT NULL
      ON CONFLICT (session_id, source_message_id) DO NOTHING`);
    return Number(turns.rowCount || 0) + Number(attempts.rowCount || 0);
  } catch (e) {
    if (e && e.code === '42P01') return 0;
    throw e;
  }
}

async function ensureMemdaPerformanceSchema(pool, schema) {
  if (schema !== 'memda') return false;
  const { rows } = await pool.query(
    `SELECT 1
       FROM information_schema.tables
      WHERE table_schema = 'memda' AND table_name = 'memories'`,
  );
  if (!rows.length) return false;
  await pool.query(`
    CREATE OR REPLACE FUNCTION storage.archive_metadata_text(
      input_text TEXT,
      requested_reason TEXT,
      archived_at_text TEXT,
      preserve_existing_reason BOOLEAN
    )
    RETURNS TEXT LANGUAGE plpgsql IMMUTABLE AS $$
    DECLARE
      normalized TEXT := COALESCE(input_text, '{}');
      output TEXT := '{';
      first_field BOOLEAN := TRUE;
      reason_seen BOOLEAN := FALSE;
      archived_seen BOOLEAN := FALSE;
      effective_reason TEXT := COALESCE(requested_reason, '');
      rendered_value TEXT;
      field RECORD;
    BEGIN
      BEGIN
        IF jsonb_typeof(normalized::jsonb) <> 'object' THEN normalized := '{}'; END IF;
      EXCEPTION WHEN others THEN
        normalized := '{}';
      END;
      FOR field IN
        SELECT entry.key, entry.value, entry.ordinality
          FROM json_each(normalized::json) WITH ORDINALITY AS entry(key, value, ordinality)
         ORDER BY entry.ordinality
      LOOP
        rendered_value := field.value::text;
        IF field.key = 'archive_reason' THEN
          reason_seen := TRUE;
          IF preserve_existing_reason AND effective_reason = ''
             AND jsonb_typeof(field.value::jsonb) = 'string' THEN
            effective_reason := field.value #>> '{}';
          END IF;
          rendered_value := to_json(effective_reason)::text;
        ELSIF field.key = 'archived_at' THEN
          archived_seen := TRUE;
          rendered_value := to_json(COALESCE(archived_at_text, ''))::text;
        END IF;
        IF NOT first_field THEN output := output || ','; END IF;
        output := output || to_json(field.key)::text || ':' || rendered_value;
        first_field := FALSE;
      END LOOP;
      IF NOT reason_seen THEN
        IF NOT first_field THEN output := output || ','; END IF;
        output := output || '"archive_reason":' || to_json(effective_reason)::text;
        first_field := FALSE;
      END IF;
      IF NOT archived_seen THEN
        IF NOT first_field THEN output := output || ','; END IF;
        output := output || '"archived_at":' || to_json(COALESCE(archived_at_text, ''))::text;
      END IF;
      RETURN output || '}';
    END;
    $$;

    ALTER TABLE memda.memories ADD COLUMN IF NOT EXISTS search_tsv TSVECTOR
      GENERATED ALWAYS AS (to_tsvector('simple', COALESCE(content, ''))) STORED;
    ALTER TABLE memda.memories ADD COLUMN IF NOT EXISTS trigger_hint_tsv TSVECTOR
      GENERATED ALWAYS AS (to_tsvector('simple', COALESCE(trigger_hint, ''))) STORED;
    CREATE INDEX IF NOT EXISTS idx_memories_active_search_fts
      ON memda.memories USING GIN (search_tsv)
      WHERE archived_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_trigger_hint_tsv
      ON memda.memories USING GIN (trigger_hint_tsv);
  `);

  const vectorTables = await pool.query(
    `SELECT table_name
       FROM information_schema.tables
      WHERE table_schema = 'memda'
        AND table_name IN ('embedding_map', 'embedding_vectors')`,
  );
  const vectorTableNames = new Set(vectorTables.rows.map((row) => row.table_name));
  if (vectorTableNames.has('embedding_map') && vectorTableNames.has('embedding_vectors')) {
    await pool.query(`
      ALTER TABLE memda.embedding_vectors
        ADD COLUMN IF NOT EXISTS entity_type TEXT,
        ADD COLUMN IF NOT EXISTS model TEXT,
        ADD COLUMN IF NOT EXISTS source TEXT,
        ADD COLUMN IF NOT EXISTS domain TEXT,
        ADD COLUMN IF NOT EXISTS topic TEXT,
        ADD COLUMN IF NOT EXISTS entity_status TEXT;

      UPDATE memda.embedding_vectors AS vectors
         SET entity_type = map.entity_type,
             model = map.model,
             source = memory.source,
             domain = memory.domain,
             topic = memory.topic,
             entity_status = knowledge.status
        FROM memda.embedding_map AS map
        LEFT JOIN memda.memories AS memory
          ON map.entity_type = 'memory' AND memory.id::text = map.entity_id
        LEFT JOIN memda.knowledge AS knowledge
          ON map.entity_type = 'knowledge' AND knowledge.id::text = map.entity_id
       WHERE map.rowid = vectors.rowid
         AND (
           vectors.entity_type IS DISTINCT FROM map.entity_type
           OR vectors.model IS DISTINCT FROM map.model
           OR vectors.source IS DISTINCT FROM memory.source
           OR vectors.domain IS DISTINCT FROM memory.domain
           OR vectors.topic IS DISTINCT FROM memory.topic
           OR vectors.entity_status IS DISTINCT FROM knowledge.status
         );

      CREATE OR REPLACE FUNCTION memda.sync_memory_embedding_dimensions()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE memda.embedding_vectors AS vectors
           SET source = NEW.source,
               domain = NEW.domain,
               topic = NEW.topic
          FROM memda.embedding_map AS map
         WHERE map.rowid = vectors.rowid
           AND map.entity_type = 'memory'
           AND map.entity_id = NEW.id::text;
        RETURN NEW;
      END;
      $$;

      DROP TRIGGER IF EXISTS sync_memory_embedding_dimensions ON memda.memories;
      CREATE TRIGGER sync_memory_embedding_dimensions
        AFTER INSERT OR UPDATE OF source, domain, topic ON memda.memories
        FOR EACH ROW EXECUTE FUNCTION memda.sync_memory_embedding_dimensions();

      CREATE OR REPLACE FUNCTION memda.sync_knowledge_embedding_dimensions()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE memda.embedding_vectors AS vectors
           SET entity_status = NEW.status
          FROM memda.embedding_map AS map
         WHERE map.rowid = vectors.rowid
           AND map.entity_type = 'knowledge'
           AND map.entity_id = NEW.id::text;
        RETURN NEW;
      END;
      $$;

      DROP TRIGGER IF EXISTS sync_knowledge_embedding_dimensions ON memda.knowledge;
      CREATE TRIGGER sync_knowledge_embedding_dimensions
        AFTER INSERT OR UPDATE OF status ON memda.knowledge
        FOR EACH ROW EXECUTE FUNCTION memda.sync_knowledge_embedding_dimensions();
    `);
    // Startup schema sync runs outside a transaction. Concurrent builds avoid
    // blocking live vector reads and writes while upgrading an existing mirror.
    await pool.query(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_embedding_vectors_scope
        ON memda.embedding_vectors(entity_type, model)
    `);
    await pool.query(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS embedding_vectors_memory_hnsw
        ON memda.embedding_vectors USING hnsw (embedding halfvec_l2_ops)
        WHERE entity_type = 'memory'
    `);
    await pool.query(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS embedding_vectors_knowledge_hnsw
        ON memda.embedding_vectors USING hnsw (embedding halfvec_l2_ops)
        WHERE entity_type = 'knowledge'
    `);
  }
  return true;
}

const { ensureCtmPermissionResolutionIndexes, ensureCtmSessionWorkspaceActivitySchema } = require('./ctm-core-schema');

async function syncShadowSchemaAdditive({ pool, sourceIdentity, logger = console } = {}) {
  if (!pool) throw new Error('shadow schema sync requires a Postgres pool');
  const identity = resolveIdentity(sourceIdentity);
  if (!identity) return { skipped: true, reason: 'missing-source-identity' };
  if (!fs.existsSync(identity.sqlitePath)) {
    return { skipped: true, reason: 'sqlite-path-missing', schema: identity.schema, sqlitePath: identity.sqlitePath };
  }

  const helpers = schemaPort;
  const { tables, skipped } = helpers.introspect(identity.sqlitePath);
  const reports = [];
  for (const tableMeta of tables) {
    reports.push(await syncTable(pool, identity.schema, tableMeta, helpers));
  }
  const conversationSourceAliasesBackfilled = await backfillConversationSourceAliases(
    pool, identity.schema
  );
  const performanceSchemaEnsured = await ensureMemdaPerformanceSchema(pool, identity.schema);
  const permissionResolutionIndexesEnsured = await ensureCtmPermissionResolutionIndexes(pool, identity.schema);
  const sessionWorkspaceActivitySchemaEnsured = await ensureCtmSessionWorkspaceActivitySchema(pool, identity.schema);
  const resurrectedDead = await resurrectSchemaDeadOutbox(pool);
  const created = reports.filter((r) => r.created).length;
  const columnsAdded = reports.reduce((sum, r) => sum + r.columnsAdded.length, 0);
  if (created || columnsAdded || resurrectedDead) {
    warn(
      logger,
      `[storage] ${identity.schema} shadow schema sync applied ${created} table(s), ${columnsAdded} column(s), resurrected ${resurrectedDead} schema-dead outbox row(s)`,
    );
  }
  return {
    skipped: false,
    schema: identity.schema,
    sqlitePath: identity.sqlitePath,
    tables: reports.length,
    skippedTables: skipped || [],
    created,
    columnsAdded,
    conversationSourceAliasesBackfilled,
    performanceSchemaEnsured,
    permissionResolutionIndexesEnsured,
    sessionWorkspaceActivitySchemaEnsured,
    resurrectedDead,
    reports,
  };
}

module.exports = {
  syncShadowSchemaAdditive,
  resurrectSchemaDeadOutbox,
  backfillConversationSourceAliases,
  ensureMemdaPerformanceSchema,
};

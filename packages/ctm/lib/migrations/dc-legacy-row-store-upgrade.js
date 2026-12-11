'use strict';

const crypto = require('crypto');

const RETIRED_SETTING = 'session_conversations.retired';
const STATUS_SETTING = 'session_conversations.retirement.status';
const LAST_RUN_SETTING = 'session_conversations.retirement.last_run';
const LAST_ERROR_SETTING = 'session_conversations.retirement.last_error';

function sha1(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex');
}

function tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function tableHasColumn(db, table, column) {
  try { return tableColumns(db, table).includes(column); }
  catch { return false; }
}

const { ensureSettingsTable, setSetting, getSetting } = require('./dc-legacy-upgrade-settings');

function markRetired(db) {
  setSetting(db, RETIRED_SETTING, '1');
  setSetting(db, STATUS_SETTING, 'retired');
  setSetting(db, LAST_ERROR_SETTING, '');
}

function markRetiredIfAbsent(db) {
  if (tableExists(db, 'session_conversations')) return false;
  markRetired(db);
  return true;
}

// v23 retired session_message_rows. Legacy blobs are projected straight into the
// conversation v2 store (the same adapter/commit path live ingest uses), so an old
// install upgrading through this worker can never resurrect the retired table
// and trip the v23 backfill-and-drop guard on its next boot.
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../conversation-store-v2');
const { prepareHistoryLifetimeForOfflineWrite } = require('./v44-conversation-history-lifetime');
const { messagesToDurableItems } = require('../conversation-provider-adapters');
const { normalizeProvider } = require('@memda/shared/conversation-admission');
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');

function providerFor(row) {
  // 'host' admits no durable text (it is reserved for host-authored summaries), so a
  // blob without a recorded model provider is projected as a Memda structured
  // projection -- the same provider the in-repo conversation fixtures replay blobs as.
  return normalizeProvider(row?.model_provider) || normalizeProvider(row?.provider) || 'memda';
}

function legacySourceId(sessionId) {
  return `migration:session_conversations:${sessionId}`;
}

function countCanonicalItems(db, sessionId) {
  return Number(db.prepare(`
    SELECT COUNT(*) AS n
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id = i.session_id AND p.stable_key = i.stable_key
     WHERE i.session_id = ? AND p.visible = 1
  `).get(sessionId)?.n || 0);
}

function durableItemsFor(sessionId, row, messages) {
  const provider = providerFor(row);
  return messagesToDurableItems(messages.map((message, index) => {
    const role = roleOf(message);
    const text = textOf(message);
    return {
    ...(message && typeof message === 'object' ? message : {}),
    role,
    text,
    // Conversation-view: a legacy blob message carries no
    // provenance -- nothing decided one when it was written -- so this upgrade,
    // which is that row's ingest, classifies it once with the same classifier
    // migration v25 uses. Without it admission refuses every legacy prompt.
    provenance: message?.provenance
      || (role === 'user' ? classifyUserProvenance({ provider, text }).provenance : ''),
    timestamp: String(message?.timestamp || ''),
    uuid: message?.uuid || message?.message_uuid || messageUuid(sessionId, index, message),
    };
  }), { provider, canonicalSessionId: sessionId, sourceId: legacySourceId(sessionId) });
}

function ensureLegacyMigrationColumns(db) {
  if (!tableExists(db, 'session_conversations')) return [];
  const cols = tableColumns(db, 'session_conversations');
  if (!cols.includes('retirement_error')) {
    db.exec("ALTER TABLE session_conversations ADD COLUMN retirement_error TEXT DEFAULT ''");
  }
  if (!cols.includes('retirement_attempted_at')) {
    db.exec("ALTER TABLE session_conversations ADD COLUMN retirement_attempted_at TEXT DEFAULT ''");
  }
  return tableColumns(db, 'session_conversations');
}

function legacyIdColumn(db) {
  const cols = tableColumns(db, 'session_conversations');
  if (cols.includes('ctm_session_id')) return 'ctm_session_id';
  if (cols.includes('session_id')) return 'session_id';
  return '';
}

function textOf(message) {
  const candidates = [message?.text, message?.content, message?.message];
  for (const value of candidates) {
    if (typeof value === 'string') return value;
    if (value != null) {
      try { return JSON.stringify(value); }
      catch { return String(value); }
    }
  }
  return '';
}

function roleOf(message) {
  const role = String(message?.role || '').trim();
  return role || 'unknown';
}

function metaFor(message) {
  const metadata = message?.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  const out = { tcol: 1, legacy: 'session_conversations' };
  if (Object.keys(metadata).length) out.metadata = metadata;
  if (message?.parentUuid) out.parentUuid = message.parentUuid;
  return JSON.stringify(out);
}

function messageUuid(sessionId, index, message) {
  return sha1([
    sessionId,
    index,
    roleOf(message),
    message?.timestamp || '',
    textOf(message),
  ].join('\0'));
}

function countRemainingBlobs(db) {
  if (!tableExists(db, 'session_conversations')) return 0;
  return Number(db.prepare(`
    SELECT COUNT(*) AS n
      FROM session_conversations
     WHERE messages IS NOT NULL
       AND messages != '[]'
       AND length(messages) > 2
  `).get()?.n || 0);
}

function countMigratableBlobs(db) {
  if (!tableExists(db, 'session_conversations')) return 0;
  const hasError = tableHasColumn(db, 'session_conversations', 'retirement_error');
  return Number(db.prepare(`
    SELECT COUNT(*) AS n
      FROM session_conversations
     WHERE messages IS NOT NULL
       AND messages != '[]'
       AND length(messages) > 2
       ${hasError ? "AND COALESCE(retirement_error, '') = ''" : ''}
  `).get()?.n || 0);
}

function retirementStatus(db) {
  if (!tableExists(db, 'session_conversations')) {
    return {
      tableExists: false,
      retired: getSetting(db, RETIRED_SETTING) === '1',
      remaining: 0,
      migratable: 0,
      status: getSetting(db, STATUS_SETTING) || '',
    };
  }
  ensureLegacyMigrationColumns(db);
  const remaining = countRemainingBlobs(db);
  const migratable = countMigratableBlobs(db);
  const failed = Number(db.prepare(`
    SELECT COUNT(*) AS n
      FROM session_conversations
     WHERE COALESCE(retirement_error, '') != ''
       AND messages IS NOT NULL
       AND messages != '[]'
       AND length(messages) > 2
  `).get()?.n || 0);
  return {
    tableExists: true,
    retired: getSetting(db, RETIRED_SETTING) === '1',
    remaining,
    migratable,
    failed,
    status: getSetting(db, STATUS_SETTING) || '',
  };
}

function selectBatch(db, batchSize) {
  const cols = ensureLegacyMigrationColumns(db);
  const idCol = cols.includes('ctm_session_id') ? 'ctm_session_id' : (cols.includes('session_id') ? 'session_id' : '');
  if (!idCol) return [];
  const orderCol = cols.includes('imported_at') ? 'imported_at' : 'id';
  return db.prepare(`
    SELECT *, ${idCol} AS ctm_session_id
      FROM session_conversations
     WHERE messages IS NOT NULL
       AND messages != '[]'
       AND length(messages) > 2
       AND COALESCE(retirement_error, '') = ''
     ORDER BY ${orderCol} DESC
     LIMIT ?
  `).all(Math.max(1, Number(batchSize) || 100));
}

function upsertCanonicalMetadata(db, row, sessionId, messages) {
  if (!sessionId) return;
  const now = new Date().toISOString();
  const title = String(row.title || row.first_message || '').slice(0, 500);
  const projectPath = String(row.project_path || '');
  const createdAt = String(row.session_created_at || row.imported_at || '');
  const updatedAt = String(row.last_message_at || row.imported_at || now);
  const provider = String(row.model_provider || '');
  if (tableExists(db, 'ctm_sessions')) {
    try {
      db.prepare(`
        INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, COALESCE(NULLIF(?, ''), datetime('now')), COALESCE(NULLIF(?, ''), datetime('now')))
        ON CONFLICT(id) DO UPDATE SET
          provider = COALESCE(NULLIF(excluded.provider, ''), ctm_sessions.provider),
          project_path = COALESCE(NULLIF(excluded.project_path, ''), ctm_sessions.project_path),
          cwd = COALESCE(NULLIF(excluded.cwd, ''), ctm_sessions.cwd),
          title = COALESCE(NULLIF(excluded.title, ''), ctm_sessions.title),
          updated_at = COALESCE(NULLIF(excluded.updated_at, ''), datetime('now'))
      `).run(sessionId, provider, projectPath, projectPath, title, createdAt, updatedAt);
    } catch {}
  }
  if (tableExists(db, 'agent_sessions')) {
    try {
      db.prepare(`
        INSERT INTO agent_sessions (
          agent_session_id, ctm_session_id, provider, model_provider, project_path, title,
          first_message, last_user_content, first_assistant_text, rename_name, file_size,
          import_parser_version, compact_bak_size, tokens_total, tokens_ctx, tokens_window,
          tokens_exact, tokens_breakdown, tokens_updated_at, modified_at, hostname, model,
          git_branch, user_msg_count, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(NULLIF(?, ''), datetime('now')), datetime('now'))
        ON CONFLICT(agent_session_id) DO UPDATE SET
          ctm_session_id = COALESCE(agent_sessions.ctm_session_id, excluded.ctm_session_id),
          provider = COALESCE(NULLIF(excluded.provider, ''), agent_sessions.provider),
          model_provider = COALESCE(NULLIF(excluded.model_provider, ''), agent_sessions.model_provider),
          project_path = COALESCE(NULLIF(excluded.project_path, ''), agent_sessions.project_path),
          title = COALESCE(NULLIF(excluded.title, ''), agent_sessions.title),
          first_message = COALESCE(NULLIF(excluded.first_message, ''), agent_sessions.first_message),
          last_user_content = COALESCE(NULLIF(excluded.last_user_content, ''), agent_sessions.last_user_content),
          first_assistant_text = COALESCE(NULLIF(excluded.first_assistant_text, ''), agent_sessions.first_assistant_text),
          rename_name = COALESCE(NULLIF(excluded.rename_name, ''), agent_sessions.rename_name),
          file_size = CASE WHEN excluded.file_size > 0 THEN excluded.file_size ELSE agent_sessions.file_size END,
          import_parser_version = CASE WHEN excluded.import_parser_version > 0 THEN excluded.import_parser_version ELSE agent_sessions.import_parser_version END,
          compact_bak_size = CASE WHEN excluded.compact_bak_size > 0 THEN excluded.compact_bak_size ELSE agent_sessions.compact_bak_size END,
          tokens_total = COALESCE(excluded.tokens_total, agent_sessions.tokens_total),
          tokens_ctx = COALESCE(excluded.tokens_ctx, agent_sessions.tokens_ctx),
          tokens_window = COALESCE(excluded.tokens_window, agent_sessions.tokens_window),
          tokens_exact = CASE WHEN excluded.tokens_total IS NOT NULL THEN excluded.tokens_exact ELSE agent_sessions.tokens_exact END,
          tokens_breakdown = COALESCE(excluded.tokens_breakdown, agent_sessions.tokens_breakdown),
          tokens_updated_at = CASE WHEN excluded.tokens_total IS NOT NULL THEN COALESCE(NULLIF(excluded.tokens_updated_at, ''), datetime('now')) ELSE agent_sessions.tokens_updated_at END,
          modified_at = CASE
            WHEN excluded.modified_at IS NULL OR excluded.modified_at = '' THEN agent_sessions.modified_at
            WHEN agent_sessions.modified_at IS NULL OR agent_sessions.modified_at = '' THEN excluded.modified_at
            WHEN excluded.modified_at > agent_sessions.modified_at THEN excluded.modified_at
            ELSE agent_sessions.modified_at
          END,
          hostname = COALESCE(NULLIF(excluded.hostname, ''), agent_sessions.hostname),
          model = COALESCE(NULLIF(excluded.model, ''), agent_sessions.model),
          git_branch = COALESCE(NULLIF(excluded.git_branch, ''), agent_sessions.git_branch),
          user_msg_count = CASE WHEN excluded.user_msg_count > 0 THEN excluded.user_msg_count ELSE agent_sessions.user_msg_count END,
          updated_at = datetime('now')
      `).run(
        sessionId,
        sessionId,
        provider,
        provider,
        projectPath,
        title,
        String(row.first_message || '').slice(0, 500),
        String(row.last_user_content || '').slice(0, 500),
        String(row.first_assistant_text || '').slice(0, 500),
        String(row.rename_name || '').slice(0, 500),
        Number(row.file_size || 0) || 0,
        Number(row.import_parser_version || 0) || 0,
        Number(row.compact_bak_size || 0) || 0,
        row.tokens_total == null ? null : Number(row.tokens_total),
        row.tokens_ctx == null ? null : Number(row.tokens_ctx),
        row.tokens_window == null ? null : Number(row.tokens_window),
        Number(row.tokens_exact || 0) || 0,
        row.tokens_breakdown || null,
        row.tokens_updated_at || '',
        updatedAt,
        row.hostname || '',
        row.model_id || '',
        row.git_branch || '',
        Number(row.user_msg_count || 0) || messages.filter((msg) => roleOf(msg) === 'user').length,
        createdAt,
      );
    } catch {}
  }
}

function markRowError(db, sessionId, error) {
  const idCol = legacyIdColumn(db);
  if (!idCol) return;
  db.prepare(`
    UPDATE session_conversations
       SET retirement_error = ?,
           retirement_attempted_at = datetime('now')
     WHERE ${idCol} = ?
  `).run(String(error || 'migration_error').slice(0, 500), sessionId);
}

function clearBlob(db, sessionId) {
  const idCol = legacyIdColumn(db);
  if (!idCol) return;
  db.prepare(`
    UPDATE session_conversations
       SET messages = '[]',
           retirement_error = '',
           retirement_attempted_at = datetime('now')
     WHERE ${idCol} = ?
  `).run(sessionId);
}

function migrateBatch(db, batchSize, dryRun = false) {
  const rows = selectBatch(db, batchSize);

  let sessions = 0;
  let inserted = 0;
  let alreadyComplete = 0;
  let failed = 0;
  let incomplete = 0;

  const tx = db.transaction((sessionId, row, items) => {
    commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: legacySourceId(sessionId),
        provider: providerFor(row),
        sourceFingerprint: `session_conversations-json:${items.length}`,
        byteOffset: items.length,
        sourceSize: items.length,
        parserVersion: 1,
      },
    });
    const canonical = countCanonicalItems(db, sessionId);
    if (canonical >= items.length) {
      clearBlob(db, sessionId);
    } else {
      markRowError(db, sessionId, `item_count_mismatch:${canonical}/${items.length}`);
    }
    return items.length;
  });

  for (const row of rows) {
    const sessionId = String(row.ctm_session_id || '').trim();
    if (!sessionId) continue;
    let messages;
    try { messages = JSON.parse(row.messages || '[]'); }
    catch (err) {
      failed++;
      if (!dryRun) markRowError(db, sessionId, `json_parse:${err.message}`);
      continue;
    }
    if (!Array.isArray(messages)) {
      failed++;
      if (!dryRun) markRowError(db, sessionId, 'messages_not_array');
      continue;
    }
    if (!dryRun) upsertCanonicalMetadata(db, row, sessionId, messages);
    if (messages.length === 0) {
      if (!dryRun) clearBlob(db, sessionId);
      continue;
    }
    sessions++;
    let items;
    try { items = durableItemsFor(sessionId, row, messages); }
    catch (err) {
      failed++;
      if (!dryRun) markRowError(db, sessionId, `durable_items:${err.message}`);
      continue;
    }
    if (items.length === 0) {
      // Nothing admissible (empty/whitespace-only messages): the blob carries no
      // durable text, so there is nothing to preserve before clearing it.
      if (!dryRun) clearBlob(db, sessionId);
      continue;
    }
    if (countCanonicalItems(db, sessionId) >= items.length) {
      alreadyComplete++;
      if (!dryRun) clearBlob(db, sessionId);
      continue;
    }
    incomplete++;
    if (dryRun) inserted += items.length;
    else {
      try { inserted += tx(sessionId, row, items); }
      catch (err) {
        failed++;
        markRowError(db, sessionId, `v2_commit:${err.message}`);
      }
    }
  }

  return {
    sessions,
    inserted,
    alreadyComplete,
    incomplete,
    failed,
    remaining: countRemainingBlobs(db),
    migratable: countMigratableBlobs(db),
  };
}

function retireTable(db, mode, dryRun = false) {
  if (!mode || mode === 'none') return { retired: false };
  if (!tableExists(db, 'session_conversations')) {
    if (!dryRun) markRetired(db);
    return { retired: false, reason: 'missing' };
  }
  const remaining = countRemainingBlobs(db);
  if (remaining > 0) return { retired: false, reason: 'migration_incomplete', remaining };
  if (dryRun) return { retired: false, dryRun: true, mode };

  markRetired(db);
  if (mode === 'drop') {
    db.exec('DROP TABLE IF EXISTS session_conversations');
    return { retired: true, mode };
  }
  const archive = `session_conversations_legacy_retired_${Date.now()}`;
  db.exec(`ALTER TABLE session_conversations RENAME TO ${archive}`);
  return { retired: true, mode: 'archive', archive };
}

function mergeStats(total, next) {
  for (const key of ['sessions', 'inserted', 'alreadyComplete', 'incomplete', 'failed']) {
    total[key] = (Number(total[key]) || 0) + (Number(next[key]) || 0);
  }
  total.remaining = next.remaining;
  total.migratable = next.migratable;
  return total;
}

function runRetirementMigration(db, opts = {}) {
  const dryRun = !!opts.dryRun;
  const mode = opts.mode || 'none';
  const batchSize = Math.max(1, Number(opts.batchSize || 100) || 100);
  const maxBatches = Number.isFinite(Number(opts.maxBatches))
    ? Math.max(1, Math.floor(Number(opts.maxBatches)))
    : Infinity;

  ensureSettingsTable(db);
  if (!tableExists(db, 'session_conversations')) {
    if (!dryRun && (mode === 'drop' || mode === 'archive')) markRetired(db);
    return {
      ok: true,
      skipped: 'session_conversations_missing',
      migrated: { sessions: 0, inserted: 0, alreadyComplete: 0, incomplete: 0, failed: 0, remaining: 0, migratable: 0 },
      retired: { retired: false, reason: 'missing' },
      status: retirementStatus(db),
    };
  }

  ensureConversationStoreV2(db);
  if (!dryRun) prepareHistoryLifetimeForOfflineWrite(db);
  ensureLegacyMigrationColumns(db);
  if (!dryRun) {
    setSetting(db, STATUS_SETTING, 'running');
    setSetting(db, LAST_RUN_SETTING, new Date().toISOString());
    setSetting(db, LAST_ERROR_SETTING, '');
  }

  const migrated = { sessions: 0, inserted: 0, alreadyComplete: 0, incomplete: 0, failed: 0, remaining: 0, migratable: 0 };
  let batches = 0;
  for (;;) {
    if (batches >= maxBatches) break;
    const batch = migrateBatch(db, batchSize, dryRun);
    batches++;
    mergeStats(migrated, batch);
    if (dryRun || batch.remaining === 0 || batch.sessions === 0 || batch.migratable === 0) break;
  }

  const retired = retireTable(db, mode, dryRun);
  const status = retirementStatus(db);
  if (!dryRun) {
    if (retired.retired || !status.tableExists) {
      markRetired(db);
    } else if (status.remaining > 0 && status.migratable === 0) {
      setSetting(db, STATUS_SETTING, 'blocked');
      setSetting(db, LAST_ERROR_SETTING, `${status.failed || 0} legacy conversation blob(s) could not be parsed`);
    } else {
      setSetting(db, STATUS_SETTING, status.remaining > 0 ? 'pending' : 'complete');
    }
  }

  return { ok: true, dryRun, batchSize, maxBatches, batches, migrated, retired, status: retirementStatus(db) };
}

module.exports = {
  RETIRED_SETTING,
  STATUS_SETTING,
  LAST_RUN_SETTING,
  LAST_ERROR_SETTING,
  tableExists,
  markRetired,
  markRetiredIfAbsent,
  countRemainingBlobs,
  countMigratableBlobs,
  retirementStatus,
  runRetirementMigration,
};

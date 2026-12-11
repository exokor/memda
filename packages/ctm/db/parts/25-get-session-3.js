const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const migrateTo = require('./05-migrate-to');
const currentHosted = require('./06-current-hosted');
const migrateTo2 = require('./08-migrate-to-2');
const pclassifyDomain = require('./10-classify-domain');
const recordSync = require('./14-record-sync');
const normalizeReview = require('./19-normalize-review');
// 20-update-startup requires none of 25-get-session-3's siblings back, so this is not a cycle;
// it is the module that owns the startup_tasks restorable predicate existingSessionIds reuses.
const updateStartup = require('./20-update-startup');



function recordLeadRouteLaunchOwnership(input = {}) {
  const sessionId = String(input.ctmSessionId || '');
  const routeId = String(input.routeId || '');
  const alias = String(input.alias || routeId);
  const model = String(input.model || '');
  const agent = String(input.agent || '');
  const ownership = input.ownership || {};
  const generation = Number(ownership.processGeneration);
  const providerThreadId = String(ownership.providerThreadId || '');
  const bindings = Array.isArray(input.bindings) ? input.bindings : [];
  if (!sessionId || !routeId || !alias || !model || !['codex', 'claude'].includes(agent)
      || !/^ctml_[0-9a-f]{32}$/.test(String(ownership.token || ''))
      || ownership.transitionId != null || ownership.staged === true
      || !Number.isSafeInteger(generation) || generation < 1
      || providerThreadId.length > 256 || routeId.length > 200 || alias.length > 200 || model.length > 200
      || !/^[a-f0-9]{64}$/.test(String(ownership.profileFingerprint || ''))
      || !/^[a-f0-9]{64}$/.test(String(ownership.factsRevision || ''))
      || !bindings.length || bindings.length > 16 || bindings.some((binding) => !binding || binding.alias !== alias
        || binding.wireModelId !== model || binding.harness !== (agent === 'codex' ? 'codex-cli' : 'claude-code'))) return false;
  const core = writeLock.getDomainDb('core');
  const tx = core.transaction(() => {
    const priorRoute = core.prepare('SELECT process_generation FROM session_lead_route WHERE ctm_session_id=?').get(sessionId);
    const priorToken = core.prepare('SELECT process_generation FROM session_lead_token WHERE ctm_session_id=?').get(sessionId);
    if (Number(priorRoute?.process_generation || 0) >= generation
        || Number(priorToken?.process_generation || 0) >= generation) return false;
    core.prepare(`INSERT INTO session_lead_token
      (ctm_session_id,agent,route_id,alias,model,token,created_at,profile_fingerprint,facts_revision,process_generation,transition_id,bindings_json,provider_thread_id,native_transport,native_cert_fingerprint,native_settings_ref)
      VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,NULL) -- all three native fields are pinned to the legacy lane: this writer only installs a routed-primary owner
      ON CONFLICT(ctm_session_id) DO UPDATE SET agent=excluded.agent,route_id=excluded.route_id,alias=excluded.alias,
        model=excluded.model,token=excluded.token,created_at=excluded.created_at,profile_fingerprint=excluded.profile_fingerprint,
        facts_revision=excluded.facts_revision,process_generation=excluded.process_generation,transition_id=NULL,
        bindings_json=excluded.bindings_json,provider_thread_id=excluded.provider_thread_id,native_transport=excluded.native_transport,native_cert_fingerprint=NULL,native_settings_ref=NULL`).run(
      sessionId, agent, routeId, alias, model, ownership.token, new Date().toISOString(), ownership.profileFingerprint,
      ownership.factsRevision, generation, JSON.stringify(bindings), providerThreadId || null, 'legacy-bearer');
    core.prepare(`INSERT INTO session_lead_route
      (ctm_session_id,agent,route_id,model,display,context_window,updated_at,profile_fingerprint,facts_revision,process_generation,transition_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,NULL)
      ON CONFLICT(ctm_session_id) DO UPDATE SET agent=excluded.agent,route_id=excluded.route_id,model=excluded.model,
        display=excluded.display,context_window=excluded.context_window,updated_at=excluded.updated_at,
        profile_fingerprint=excluded.profile_fingerprint,facts_revision=excluded.facts_revision,
        process_generation=excluded.process_generation,transition_id=NULL`).run(
      sessionId, agent, routeId, model, String(input.display || model).slice(0, 200),
      Number.isSafeInteger(input.contextWindow) && input.contextWindow > 0 ? input.contextWindow : null,
      new Date().toISOString(), ownership.profileFingerprint, ownership.factsRevision, generation);
    return true;
  });
  const recorded = tx();
  if (recorded) recordSync.flushWal();
  return recorded;
}

// --- Auto-tag all prompts (bulk operation) ---
function autoTagAllPrompts() {
  const d = writeLock.getDomainDb('core');
  const localInstanceId = currentHosted._currentHostedInstanceId();
  const prompts = d.prepare("SELECT id, title, content FROM prompts WHERE COALESCE(origin_instance_id, '') IN ('', ?)").all(localInstanceId);
  const stmt = d.prepare('UPDATE prompts SET domain_tags = ?, updated_at = datetime(\'now\') WHERE id = ?');
  let updated = 0;
  const txn = d.transaction(() => {
    for (const p of prompts) {
      const tags = pclassifyDomain.classifyDomain(p.title, p.content);
      const changes = stmt.run(JSON.stringify(tags), p.id).changes || 0;
      if (!changes) continue;
      updated++;
      recordSync._maybeEnqueueDomainOutbox(d, 'prompts', {
        entityType: 'prompt',
        entityId: String(p.id),
        op: 'upsert',
        payload: { prompt: d.prepare('SELECT * FROM prompts WHERE id = ?').get(p.id) || {} },
      });
    }
  });
  txn();
  if (updated) recordSync.flushWal();
  return { updated };
}

function invalidateSessionCachesForIds(ids) {
  const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  if (uniqueIds.length === 0) return { messages: 0, analyses: 0 };
  // Cross-domain cleanup: session_messages(+fts) are firehose, session_analyses is telemetry.
  // Post-split these live in different physical files, and a WAL transaction spanning attached
  // files is not atomic — so this may not be one cross-file transaction. Cache
  // invalidation tolerates non-atomic per-domain cleanup, so each domain runs on its own handle.
  // When the two handles are the same object (flag off, or neither domain flipped), we keep the
  // ORIGINAL single transaction for byte-identical behavior; only a real flip splits them.
  const firehoseDb = writeLock.getDomainDb('firehose');
  const telemetryDb = writeLock.getDomainDb('telemetry');
  const tableExists = (db, name) => !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?",
  ).get(name);
  let messages = 0;
  let analyses = 0;
  const runFirehose = () => {
    if (!tableExists(firehoseDb, 'session_messages')) return;
    const hasMessageFts = tableExists(firehoseDb, 'session_messages_fts');
    const selectRows = firehoseDb.prepare('SELECT id FROM session_messages WHERE ctm_session_id = ?');
    const deleteMessages = firehoseDb.prepare('DELETE FROM session_messages WHERE ctm_session_id = ?');
    const deleteFts = hasMessageFts
      ? firehoseDb.prepare('DELETE FROM session_messages_fts WHERE rowid = ?')
      : null;
    for (const sessionId of uniqueIds) {
      if (deleteFts) {
        for (const row of selectRows.all(sessionId)) deleteFts.run(row.id);
      }
      messages += deleteMessages.run(sessionId).changes || 0;
    }
  };
  const runTelemetry = () => {
    if (!tableExists(telemetryDb, 'session_analyses')) return;
    const deleteAnalyses = telemetryDb.prepare('DELETE FROM session_analyses WHERE ctm_session_id = ?');
    for (const sessionId of uniqueIds) analyses += deleteAnalyses.run(sessionId).changes || 0;
  };
  if (firehoseDb === telemetryDb) {
    firehoseDb.transaction(() => { runFirehose(); runTelemetry(); })();
  } else {
    firehoseDb.transaction(runFirehose)();
    telemetryDb.transaction(runTelemetry)();
  }
  return { messages, analyses };
}

function cleanupOrphanScrollbackIdentities() {
  // Both scrollback_identity and the startup_tasks subquery are core — route to the core
  // handle so this dispatched owner-mutation writes core.db post-flip (flag off / pre-flip
  // getDomainDb('core') === getDb(), so this is byte-identical until the core domain flips).
  const result = writeLock.getDomainDb('core').prepare(
    'DELETE FROM scrollback_identity WHERE ctm_session_id NOT IN (SELECT ctm_session_id FROM startup_tasks)',
  ).run();
  return { deleted: result.changes || 0 };
}

function deleteAgentSessionForCtm(ctmSessionId, agentSessionId) {
  // An agent row whose conversation is still stored is kept, never dropped.
  const verdict = S.agentRowGhostVerdict(writeLock.getDomainDb('core'), String(ctmSessionId || ''), String(agentSessionId || ''), '', { textDb: writeLock.dbFor('conversation_text_items_v2') });
  if (!verdict.ghost) return { deleted: 0, kept: true, reasons: verdict.reasons };
  const result = writeLock.getDomainDb('core').prepare(
    'DELETE FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id = ?',
  ).run(String(ctmSessionId || ''), String(agentSessionId || ''));
  return { deleted: result.changes || 0, kept: false, reasons: [] };
}

function reapGhostSessions(payload = {}) {
  const ids = (list) => [...new Set((list || []).map(String).filter(Boolean))];
  return S.reapGhostRows(writeLock.getDomainDb('core'), writeLock.dbFor('conversation_text_items_v2'), { legacyIds: ids(payload.legacyIds), agentIds: ids(payload.agentIds) });
}

// --- FTS search for prompts ---
function _sanitizeFtsQuery(query) {
  // FTS5 MATCH throws on special chars (quotes, parens, colons, etc.)
  // Strip everything except alphanumeric, spaces, and hyphens, then join with implicit AND
  const words = query.replace(/[^\w\s-]/g, ' ').split(/\s+/).filter(w => w.length >= 2);
  if (words.length === 0) return null;
  // Quote each word to avoid FTS5 operator interpretation
  return words.map(w => `"${w}"`).join(' ');
}

function ftsSearchPrompts(query, limit = 20) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const ftsQuery = _sanitizeFtsQuery(query);
  if (!ftsQuery) {
    const q = `%${query}%`;
    const rows = writeLock.getDomainDb('core').prepare('SELECT * FROM prompts WHERE title LIKE ? OR content LIKE ? LIMIT ?').all(q, q, limit);
    S._settingsShadow.recordRead('ftsSearchPrompts', [query, limit], rows, { primaryStart });
    return rows;
  }
  try {
    const rows = writeLock.getDomainDb('core').prepare(`
      SELECT p.*, rank
      FROM prompts_fts fts
      JOIN prompts p ON p.id = fts.rowid
      WHERE prompts_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `).all(ftsQuery, limit);
    S._settingsShadow.recordRead('ftsSearchPrompts', [query, limit], rows, { primaryStart });
    return rows;
  } catch {
    // FTS table may not exist or query still fails; fall back to LIKE
    const q = `%${query}%`;
    const rows = writeLock.getDomainDb('core').prepare(
      'SELECT * FROM prompts WHERE title LIKE ? OR content LIKE ? LIMIT ?'
    ).all(q, q, limit);
    S._settingsShadow.recordRead('ftsSearchPrompts', [query, limit], rows, { primaryStart });
    return rows;
  }
}

// --- Skill usage tracking ---
function upsertSkillUsage(skillName) {
  writeLock.getDomainDb('telemetry').prepare(`
    INSERT INTO skill_usage (skill_name, frequency, last_used_at)
    VALUES (?, 1, datetime('now'))
    ON CONFLICT(skill_name) DO UPDATE SET
      frequency = frequency + 1,
      last_used_at = datetime('now')
  `).run(skillName);
}

function listSkillUsage(limit = 50) {
  return writeLock.getDomainDb('telemetry').prepare(
    'SELECT * FROM skill_usage ORDER BY frequency DESC, last_used_at DESC LIMIT ?'
  ).all(limit);
}

// --- CTM Sessions + Agent Sessions (v1 schema) ---

function _orderedAgentSessionsForCtm(d, ctmSessionId) { // not the Memda import authority; never "fix" here — see resolveMemdaImportAuthority()
  if (!ctmSessionId) return [];
  return d.prepare(`
    SELECT *
    FROM agent_sessions
    WHERE ctm_session_id = ?
    ORDER BY COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
      updated_at DESC,
      created_at DESC
  `).all(ctmSessionId);
}

function _agentSessionIdsFromRows(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map(r => r && r.agent_session_id)
    .filter(Boolean);
}

function _sqlPlaceholders(count) {
  return Array.from({ length: count }, () => '?').join(', ');
}

// `d` stays for call-site compatibility but is unused (same idiom as ensureRuntimeKernelTables):
// this cascade spans multiple domains (startup_tasks/session_model_preferences = core,
// session_message_rows/session_messages = firehose, session_analyses = telemetry), and a single
// caller-supplied handle can only ever be right for whichever domain that handle happens to be —
// _resolveTableDb(table) is the table's OWN domain handle (falls back to the base handle for
// legacy/unclassified names like the retired `scrollback_log`, rather than dbFor()'s fail-loud
// posture, matching how the rest of this cascade already tolerates a dropped table).
function _deleteRowsBySessionIds(d, table, preferredColumn, ids) {
  void d;
  if (!ids.length || !writeLock._tableExists(table)) return 0;
  const cols = writeLock._tableColumns(table);
  const column = cols.includes(preferredColumn)
    ? preferredColumn
    : (cols.includes('session_id') ? 'session_id' : null);
  if (!column) return 0;
  const ph = _sqlPlaceholders(ids.length);
  return writeLock._resolveTableDb(table).prepare(`DELETE FROM ${table} WHERE ${column} IN (${ph})`).run(...ids).changes || 0;
}

function _deleteRowsByCtmSessionId(d, table, preferredColumn, ctmSessionId) {
  return _deleteRowsBySessionIds(d, table, preferredColumn, [ctmSessionId]);
}

function _cleanupDetachedProviderChildCtmSession(d, ctmSessionId, sourceIds) {
  const sourceIdsUnique = (sourceIds || [])
    .map(v => String(v || '').trim())
    .filter(Boolean)
    .filter((value, index, arr) => arr.indexOf(value) === index);
  let deleted = 0;
  deleted += _deleteRowsByCtmSessionId(d, 'startup_tasks', 'ctm_session_id', ctmSessionId);
  deleted += _deleteRowsByCtmSessionId(d, 'scrollback_log', 'ctm_session_id', ctmSessionId);
  deleted += _deleteRowsByCtmSessionId(d, 'prompt_queues', 'ctm_session_id', ctmSessionId);
  deleted += _deleteRowsByCtmSessionId(d, 'session_model_preferences', 'ctm_session_id', ctmSessionId);
  deleted += _deleteRowsByCtmSessionId(d, 'session_surface_preferences', 'ctm_session_id', ctmSessionId);
  if (sourceIdsUnique.length) {
    if (writeLock._tableExists('session_messages') && writeLock._tableExists('session_messages_fts')) {
      const ph = _sqlPlaceholders(sourceIdsUnique.length);
      // Set-based FTS cleanup (one statement vs per-message loop) -> O(1) lock hold.
      // session_messages_fts follows session_messages's own domain (both 'firehose' today) —
      // route via that table's handle rather than the caller-supplied `d`.
      deleted += writeLock._resolveTableDb('session_messages_fts').prepare(
        `DELETE FROM session_messages_fts WHERE rowid IN (SELECT id FROM session_messages WHERE ctm_session_id IN (${ph}))`
      ).run(...sourceIdsUnique).changes || 0;
    }
    deleted += _deleteRowsBySessionIds(d, 'session_message_rows', 'ctm_session_id', sourceIdsUnique);
    deleted += _deleteRowsBySessionIds(d, 'session_messages', 'ctm_session_id', sourceIdsUnique);
    deleted += _deleteRowsBySessionIds(d, 'session_analyses', 'ctm_session_id', sourceIdsUnique);
  }
  return deleted;
}

function detachPromotedProviderChildSessions() {
  // agent_sessions and ctm_sessions are both 'core' — route the whole read+update+delete
  // transaction through the domain's own handle. Flag off / pre-flip this is byte-identical to
  // getDb() (getDomainDb() collapses every domain to the base handle until a flip); post-flip it
  // avoids reading/writing the base file's retired shadow copies.
  const d = writeLock.getDomainDb('core');
  if (!writeLock._tableExists('agent_sessions') || !writeLock._tableExists('ctm_sessions')) {
    return { detached: 0, deletedCtmSessions: 0, cleanupRows: 0, skipped: 0 };
  }
  const rows = d.prepare(`
    SELECT
      a.agent_session_id,
      a.ctm_session_id,
      a.provider,
      a.thread_source,
      a.parent_agent_session_id,
      a.jsonl_path,
      c.id AS ctm_exists
    FROM agent_sessions a
    JOIN ctm_sessions c ON c.id = a.ctm_session_id
    WHERE lower(COALESCE(a.provider, '')) = 'codex'
      AND lower(COALESCE(a.thread_source, '')) = 'subagent'
      AND COALESCE(a.parent_agent_session_id, '') != ''
      AND COALESCE(a.ctm_session_id, '') != ''
  `).all();

  const result = { detached: 0, deletedCtmSessions: 0, cleanupRows: 0, skipped: 0 };
  const txn = d.transaction(() => {
    for (const row of rows) {
      if (!migrateTo2._isProviderChildAgentSessionRow(row) || !row.ctm_session_id || !row.agent_session_id) {
        result.skipped++;
        continue;
      }
      const owners = d.prepare('SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ?').all(row.ctm_session_id);
      if (owners.length !== 1 || owners[0].agent_session_id !== row.agent_session_id) {
        result.skipped++;
        continue;
      }
      const sourceIds = [row.ctm_session_id, row.agent_session_id];
      const detach = d.prepare(`
        UPDATE agent_sessions
        SET ctm_session_id = NULL, updated_at = datetime('now')
        WHERE agent_session_id = ? AND ctm_session_id = ?
      `).run(row.agent_session_id, row.ctm_session_id);
      if (!detach.changes) {
        result.skipped++;
        continue;
      }
      result.detached += detach.changes || 0;
      result.cleanupRows += _cleanupDetachedProviderChildCtmSession(d, row.ctm_session_id, sourceIds);
      result.deletedCtmSessions += d.prepare('DELETE FROM ctm_sessions WHERE id = ?').run(row.ctm_session_id).changes || 0;
    }
  });
  if (typeof txn.immediate === 'function') txn.immediate();
  else txn();
  return result;
}

/**
 * Schema v8: Remove provider-native child threads from CTM top-level sessions.
 *
 * Codex subagent rollout files are real provider transcripts, but they are
 * child threads of an owning Codex session. CTM should index those identities
 * for lineage/search without promoting them into Recent Sessions or restart
 * lifecycle rows. Preserve the child agent_sessions record, detach it from its
 * accidental ctm_sessions owner, then remove only the orphaned CTM tab/cache
 * rows.
 */
function migrateToV8() {
  return S._migrateToV8Impl({ setSchemaVersion: migrateTo.setSchemaVersion, detachPromotedProviderChildSessions });
}

// v18 remains the conditionally-pending domain-split boundary; registered versions above it
// run in a second halt-on-failure ladder only after migrateToV18 stamps 18.
function _defaultMigrationSteps() {
  // v63..v64 (conversation memory: prompt-origin journal, origin custody) live in
  // lib/migrations/conversation-memory-steps.js, bound LAZILY (one factory call per step) because the
  // ladder-metadata contract reads this function with no `require`. v62 (queue-session-origin) is
  // registered separately, and these two steps follow it.
  const conversationMemorySteps = () => require('../../lib/migrations/conversation-memory-steps').createConversationMemorySteps({ dbFor: writeLock.dbFor, setSchemaVersion: migrateTo.setSchemaVersion });
  return S.assertMigrationRegistry('ctm', {
    63: () => conversationMemorySteps()[63](), 64: () => conversationMemorySteps()[64](),
    62: () => require('../../lib/migrations/queue-session-origin').migrateQueueSessionOrigin({ getDb: () => writeLock.dbFor('session_queue_origin'), setSchemaVersion: migrateTo.setSchemaVersion, nextVersion: 62 }),
    1: migrateTo2.migrateToV1, 2: migrateTo2.migrateToV2, 3: migrateTo2.migrateToV3, 4: migrateTo2.migrateToV4, 5: migrateTo2.migrateToV5,
    6: migrateTo2.migrateToV6, 7: migrateTo2.migrateToV7, 8: migrateToV8, 9: normalizeReview.migrateToV9, 10: migrateTo2.migrateToV10,
    11: migrateTo2.migrateToV11, 12: migrateTo2.migrateToV12, 13: migrateTo.migrateToV13, 14: migrateTo.migrateToV14,
    15: migrateTo.migrateToV15, 16: migrateTo.migrateToV16, 17: migrateTo.migrateToV17, 19: migrateTo.migrateToV19, 20: migrateTo.migrateToV20, 21: migrateTo.migrateToV21,
    22: migrateTo.migrateToV22, 23: migrateTo.migrateToV23, 24: migrateTo.migrateToV24, 25: migrateTo.migrateToV25, 26: migrateTo.migrateToV26, 27: migrateTo.migrateToV27, 28: migrateTo.migrateToV28, 29: migrateTo.migrateToV29, 30: migrateTo.migrateToV30, 31: migrateTo.migrateToV31, 32: migrateTo.migrateToV32, 33: migrateTo.migrateToV33, 34: migrateTo.migrateToV34,
    35: () => S._migrateToV35Impl({ getDb: () => writeLock.dbFor('worker_sessions'), setSchemaVersion: migrateTo.setSchemaVersion }),
    36: () => S._migrateToV36Impl({ getDb: () => writeLock.dbFor('conversation_projection_deletes_v2'), setSchemaVersion: migrateTo.setSchemaVersion }), 37: () => S._migrateToV37Impl({ getDb: () => writeLock.dbFor('conversation_text_items_v2'), setSchemaVersion: migrateTo.setSchemaVersion, backfill: S.backfillTurnIndex }),
    38: () => S._migrateToV38Impl({ getDb: () => writeLock.dbFor('session_workspace_activity'), setSchemaVersion: migrateTo.setSchemaVersion }), 39: () => S._migrateToV39Impl({ getDb: () => writeLock.dbFor('ctm_owner_binding'), setSchemaVersion: migrateTo.setSchemaVersion }),
    40: () => S._migrateToV40Impl({ getDb: () => writeLock.dbFor('session_lead_effort'), setSchemaVersion: migrateTo.setSchemaVersion }), 41: () => S._migrateToV41Impl({ getDb: () => writeLock.dbFor('conversation_usage_turn_changes_v1'), setSchemaVersion: migrateTo.setSchemaVersion }), 42: () => S._migrateToV42Impl({ getDb: () => writeLock.dbFor('coding_session_model_state'), setSchemaVersion: migrateTo.setSchemaVersion }),
    43: () => S.migrateToV43({
      getDb: () => writeLock.dbFor('terminal_draft_request_cancellations'), setSchemaVersion: migrateTo.setSchemaVersion,
    }),
    44: () => S.migrateToV44({ getDb: () => writeLock.dbFor('conversation_session_generation_v2'), setSchemaVersion: migrateTo.setSchemaVersion }),
    45: () => S._migrateToV45Impl({ getDb: () => writeLock.dbFor('session_lead_route'), setSchemaVersion: migrateTo.setSchemaVersion }),
    46: () => S._migrateToV46Impl({ getDb: () => writeLock.dbFor('session_lead_token'), setSchemaVersion: migrateTo.setSchemaVersion }),
    47: () => S._migrateToV47Impl({ getDb: () => writeLock.dbFor('ctm_remote_command_receipts'), setSchemaVersion: migrateTo.setSchemaVersion }),
    48: () => S._migrateToV48Impl({ getDb: () => writeLock.dbFor('delegate_pref_mirror'), setSchemaVersion: migrateTo.setSchemaVersion }),
    49: () => S._migrateToV49Impl({ getDb: () => writeLock.dbFor('session_lead_route'), setSchemaVersion: migrateTo.setSchemaVersion }),
    // The ladder has one migration per version, no duplicate keys:
    // v50 native subagent launch effort, v51 native lead transport, v52 launch generations
    // (see the module's 51→52 compatibility bridge, which installs/validates the v51 native
    // transport schema before it stamps 52).
    50: () => require('../../lib/migrations/v50-subagent-launch-effort').migrateToV50({ getDb: () => writeLock.dbFor('session_lead_route'), setSchemaVersion: migrateTo.setSchemaVersion }),
    51: () => require('../../lib/migrations/v51-native-lead-transport').migrateToV51({ getDb: () => writeLock.dbFor('session_lead_token'), setSchemaVersion: migrateTo.setSchemaVersion }),
    52: () => S._migrateToV52Impl({ getDb: () => writeLock.dbFor('coding_session_launch_generations'), setSchemaVersion: migrateTo.setSchemaVersion }),
    // v53: the approved session-model-intent table. Schema-only + a one-time row
    // integrity pass; it creates no other table, seeds nothing and stamps only after both hold.
    53: () => S._migrateToV53Impl({ getDb: () => writeLock.dbFor('session_model_intent'), setSchemaVersion: migrateTo.setSchemaVersion }),
    // v54 the per-session lead model pin — an explicit model choice replayed on resume; v55 stamps blank agent_sessions.origin_instance_id rows with this database's identity (one idempotent UPDATE, sharing this line because db.js is at its size ceiling); v56 (machine pool) is host_samples + machine_self + machine_pairing_offers + machines.urls_json, all domain 'core'.
    54: () => S._migrateToV54Impl({ getDb: () => writeLock.dbFor('session_lead_model'), setSchemaVersion: migrateTo.setSchemaVersion }), 55: () => require('../../lib/migrations/v55-agent-origin-backfill').migrateToV55({ getDb: () => writeLock.dbFor('agent_sessions'), getIdentityDb: () => writeLock.dbFor('instance_identity'), setSchemaVersion: migrateTo.setSchemaVersion }), 56: () => require('../../lib/migrations/v56-host-samples-and-machine-pool').migrateToV56({ getDb: () => writeLock.dbFor('machines'), setSchemaVersion: migrateTo.setSchemaVersion }),
    // v57:
    // both delegate-preference tables admit agent='opencode'. SQLite cannot ALTER a CHECK, so the
    // migration REBUILDS them from their own stored DDL (one transaction, every row and column);
    // v48 is untouched. Idempotent by inspection of sqlite_master, so a re-run is a no-op.
    57: () => require('../../lib/migrations/v57-delegate-pref-mirror-opencode').migrateToV57({ getDb: () => writeLock.dbFor('delegate_pref_mirror'), setSchemaVersion: migrateTo.setSchemaVersion }),
    // v58: the launch row gains
    // the native-sub-agents deny fact (nullable TEXT, no default), so the UI states what a launch
    // DID instead of re-deriving the rule. One ALTER on the v48 launch table; core domain, like v48/v50.
    58: () => require('../../lib/migrations/v58-subagent-launch-native-subagents').migrateToV58({ getDb: () => writeLock.dbFor('session_subagent_pick_launch'), setSchemaVersion: migrateTo.setSchemaVersion }),
    // v59: coding_session_model_state admits the
    // DeepSeek Harness agent 'dsh'. SQLite cannot ALTER a CHECK, so v59 REBUILDS the table from its
    // own stored DDL in one transaction; v42 is untouched and a re-run is a no-op.
    59: () => require('../../lib/migrations/v59-coding-session-model-state-dsh').migrateToV59({ getDb: () => writeLock.dbFor('coding_session_model_state'), setSchemaVersion: migrateTo.setSchemaVersion }),
    // v60 (step C): the delegate pref mirror admits
    // agent 'dsh', the CTM half of the brain's migration 103 widening of `default:dsh'. SQLite cannot
    // ALTER a CHECK, so v60 REBUILDS the table from its own stored DDL in one transaction; v48 is
    // untouched and a re-run is a no-op. session_subagent_pick_launch is deliberately NOT widened:
    // no writer can reach it with 'dsh' (see the module header).
    60: () => require('../../lib/migrations/v60-delegate-pref-mirror-dsh').migrateToV60({ getDb: () => writeLock.dbFor('delegate_pref_mirror'), setSchemaVersion: migrateTo.setSchemaVersion }),
    // v61, v63 (prompt-origin
    // journal) and v64 (canonical source custody): the conversation-memory group, declared in
    // lib/migrations/conversation-memory-steps.js. The handle accessor and the schema-version writer
    // are this module's own, so every step still runs on the same handle/file and stamps through the
    // same writer. v62 is registered above.
    61: () => conversationMemorySteps()[61](), 63: () => conversationMemorySteps()[63](), 64: () => conversationMemorySteps()[64](),
  }, { reservedVersions: [18] });
}

/** Test seam only: restore the real ladder after a test stubs a step. */
function _resetMigrationStepsForTests() {
  S._migrationSteps = _defaultMigrationSteps();
}

function listSmartRoutingSummaries(sessionIds = []) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const ids = Array.isArray(sessionIds)
    ? sessionIds.map(v => String(v || '').trim()).filter(Boolean)
    : [];
  if (!ids.length || !writeLock._tableExists('smart_routing_summaries')) {
    S._settingsShadow.recordRead('listSmartRoutingSummaries', [sessionIds], {}, { primaryStart });
    return {};
  }
  const ph = _sqlPlaceholders(ids.length);
  const rows = writeLock.getDomainDb('telemetry').prepare(
    `SELECT * FROM smart_routing_summaries WHERE ctm_session_id IN (${ph})`
  ).all(...ids);
  const out = {};
  for (const row of rows) out[row.ctm_session_id] = normalizeReview._smartRoutingSummaryRow(row);
  S._settingsShadow.recordRead('listSmartRoutingSummaries', [sessionIds], out, { primaryStart });
  return out;
}

function getLatestAgentSessionForCtm(ctmSessionId, options = {}) {
  const cleanCtmSessionId = String(ctmSessionId || '').trim();
  if (!cleanCtmSessionId) return null;
  const wantedProvider = S.normalizeAgentType(options.provider || '');
  const requireTranscript = !!options.requireTranscript;
  const rows = _orderedAgentSessionsForCtm(writeLock.getDomainDb('core'), cleanCtmSessionId);
  for (const row of rows) {
    if (!row?.agent_session_id) continue;
    const rowProvider = S.normalizeAgentType(row.provider || '');
    if (wantedProvider && rowProvider && rowProvider !== wantedProvider) continue;
    if (requireTranscript && Number(row.file_size || 0) <= 0 && !String(row.jsonl_path || '').trim()) continue;
    return row;
  }
  return null;
}

/**
 * Canonical identity resolver for CTM tab IDs and provider-native agent IDs.
 *
 * Source of truth:
 * - ctm_sessions: CTM tab/session metadata.
 * - agent_sessions: all provider-native sessions linked to a CTM tab.
 *
 * This intentionally does not consult startup_tasks. startup_tasks is a
 * lifecycle/restore table; orphan recovery can use it explicitly, but normal
 * reads must not treat it as a second mapping source.
 */
function getSessionIdentity(id, db) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return null;
  // db-injectable: the read-pool worker passes its own read-only connection so the
  // prompt-index input resolution runs off the main loop (parity by construction —
  // same query bodies, different handle). Existing callers pass nothing → singleton.
  // P3 slice 8: the fallback (no db passed) now resolves via getDomainDb('core') —
  // flip-aware, byte-identical to getDb() pre-flip/flag-off. Callers that pass their
  // own `db` (read-pool worker) are unaffected — the `db ||` short-circuit means
  // getDomainDb('core') is never evaluated in that path.
  const d = db || writeLock.getDomainDb('core');

  let ctm = d.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(cleanId) || null;
  let ctmSessionId = ctm ? ctm.id : '';
  let requestedAgent = null;

  if (!ctm) {
    requestedAgent = d.prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(cleanId) || null;
    if (requestedAgent && requestedAgent.ctm_session_id) {
      ctmSessionId = requestedAgent.ctm_session_id;
      ctm = d.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(ctmSessionId) || null;
    }
  }

  if (!ctm && !requestedAgent) return null;

  const agents = ctmSessionId ? _orderedAgentSessionsForCtm(d, ctmSessionId) : (requestedAgent ? [requestedAgent] : []);
  if (!requestedAgent && cleanId !== ctmSessionId) {
    requestedAgent = agents.find(a => a.agent_session_id === cleanId) || null;
  }
  const primaryAgent = requestedAgent || agents[0] || null;
  const agentSessionIds = _agentSessionIdsFromRows(agents);

  return {
    requested_id: cleanId,
    requested_is_agent: !!(requestedAgent && requestedAgent.agent_session_id === cleanId),
    ctm_session_id: ctmSessionId || cleanId,
    ctm,
    agents,
    primaryAgent,
    primary_agent_session_id: primaryAgent ? primaryAgent.agent_session_id : '',
    agent_session_ids: agentSessionIds,
  };
}

// the ONE row selection behind the token chip (getSessionTokens) and the usage page snapshot: the primary agent row
// (the one updateSessionTokens writes) when it has a total, else the newest by datetime() (ISO and SQLite stamps mix).
function selectSessionTokensRow(sessionId, d) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const identity = getSessionIdentity(id, d);
  const primary = identity ? identity.primary_agent_session_id : '';
  const ids = [...new Set([primary, ...(identity ? identity.agent_session_ids : []), id].filter(Boolean))];
  const ctmId = identity ? identity.ctm_session_id : id;
  return d.prepare(`
    SELECT agent_session_id, ctm_session_id, provider, model, tokens_total, tokens_ctx, tokens_window, tokens_exact,
           tokens_breakdown, tokens_updated_at, updated_at, created_at
      FROM agent_sessions
     WHERE (agent_session_id IN (${_sqlPlaceholders(ids.length)}) OR ctm_session_id = ?)
       AND tokens_total IS NOT NULL
     ORDER BY (agent_session_id = ?) DESC,
              datetime(COALESCE(NULLIF(tokens_updated_at, ''), NULLIF(updated_at, ''), created_at)) DESC
     LIMIT 1
  `).get(...ids, ctmId, primary) || null;
}

function getSessionTokens(sessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  if (!sessionId) return null;
  try {
    const full = selectSessionTokensRow(sessionId, writeLock.getDomainDb('core'));
    const row = full ? { tokens_total: full.tokens_total, tokens_ctx: full.tokens_ctx, tokens_window: full.tokens_window, tokens_exact: full.tokens_exact, tokens_breakdown: full.tokens_breakdown, tokens_updated_at: full.tokens_updated_at } : null;
    S._settingsShadow.recordRead('getSessionTokens', [sessionId], row, { primaryStart });
    return row;
  } catch { return null; }
}

function getSessionConversationSourceIds(id, options = {}, db) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return [];
  const identity = getSessionIdentity(cleanId, db);
  const ids = [];
  const add = (value) => {
    const s = String(value || '').trim();
    if (s && !ids.includes(s)) ids.push(s);
  };
  if (identity?.agent_session_ids?.length) {
    for (const agentSessionId of identity.agent_session_ids) add(agentSessionId);
  } else if (identity?.requested_is_agent) {
    add(identity.requested_id);
  }
  if (options.includeCtmFallback && identity?.ctm_session_id) add(identity.ctm_session_id);
  if (ids.length === 0) add(cleanId);
  return ids;
}

// JS mirror of _orderedAgentSessionsForCtm's ORDER BY so a batched
// `WHERE ctm_session_id IN (...)` read can be grouped + sorted in memory
// instead of one prepared query per ctm session id.
//   ORDER BY COALESCE(NULLIF(modified_at,''), updated_at, created_at) DESC,
//     updated_at DESC, created_at DESC
function _orderedAgentSortKey(row) {
  const primary = (row && String(row.modified_at || '').trim())
    || (row && row.updated_at)
    || (row && row.created_at)
    || '';
  return {
    primary: String(primary || ''),
    updated_at: String((row && row.updated_at) || ''),
    created_at: String((row && row.created_at) || ''),
  };
}
function _compareOrderedAgentRowsDesc(a, b) {
  const ka = _orderedAgentSortKey(a);
  const kb = _orderedAgentSortKey(b);
  // DESC on each tier; SQLite string comparison ordering matches JS string
  // comparison for the ISO-ish timestamps stored here.
  if (ka.primary !== kb.primary) return ka.primary < kb.primary ? 1 : -1;
  if (ka.updated_at !== kb.updated_at) return ka.updated_at < kb.updated_at ? 1 : -1;
  if (ka.created_at !== kb.created_at) return ka.created_at < kb.created_at ? 1 : -1;
  return 0;
}

function normalizeDbCreatedAt(value) {
  if (!value) return '';
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

/**
 * Merge a ctm_sessions row + agent_sessions row into a unified object
 * that matches the old sessions table shape (for backward compatibility).
 */
function _mergeCtmAgent(ctm, agent, agents) {
  if (!ctm) return null;
  const agentSessionIds = _agentSessionIdsFromRows(agents || (agent ? [agent] : []));
  return {
    id: ctm.id,
    agent_session_id: agent ? agent.agent_session_id : '',
    agent_session_ids: agentSessionIds,
    agent_session_count: agentSessionIds.length,
    provider_resume_id: agent?.provider_resume_id || '',
    provider: ctm.provider || agent?.provider || 'claude',
    project_path: ctm.project_path || agent?.project_path || '',
    cwd: ctm.cwd || '',
    title: ctm.title || '',
    title_source: ctm.title_source || '',
    title_status: ctm.title_status || '',
    title_status_reason: ctm.title_status_reason || '',
    title_updated_at: ctm.title_updated_at || '',
    // last title->provider mirror outcome.
    titleMirror: { state: ctm.title_mirror_state || '', error: ctm.title_mirror_error || '', value: ctm.title_mirror_value || '', at: ctm.title_mirror_at || '' },
    user_renamed: ctm.user_renamed || 0,
    starred: ctm.starred || 0,
    origin_instance_id: ctm.origin_instance_id || '',
    current_owner_instance_id: ctm.current_owner_instance_id || '',
    execution_host_instance_id: ctm.execution_host_instance_id || '',
    sync_status: ctm.sync_status || 'local_only',
    parked_at: ctm.parked_at || '',
    first_message: agent?.first_message || '',
    last_user_content: agent?.last_user_content || '',
    first_assistant_text: agent?.first_assistant_text || '',
    rename_name: agent?.rename_name || '',
    jsonl_path: agent?.jsonl_path || '',
    file_size: agent?.file_size || 0,
    modified_at: agent?.modified_at || '',
    hostname: agent?.hostname || '',
    model: agent?.model || '',
    git_branch: agent?.git_branch || '',
    user_msg_count: agent?.user_msg_count || 0,
    created_at: ctm.created_at,
    updated_at: ctm.updated_at,
  };
}

/**
 * Resolve a session by ID. Checks ctm_sessions first (exact match),
 * then agent_sessions (maps agent ID back to CTM session).
 * Returns a unified object with CTM + agent data merged.
 */
function resolveSession(id) {
  const identity = getSessionIdentity(id);
  if (identity && identity.ctm) {
    return _mergeCtmAgent(identity.ctm, identity.primaryAgent, identity.agents);
  }
  return null;
}

/**
 * Batch the per-session synchronous restore metadata reads into
 * one precomputed pass. better-sqlite3 is synchronous, so each of the per-id
 * reads done in handleCreate's restore path (getSessionIdentity / resolveSession
 * / getLatestAgentSessionForCtm / getSessionTitleNew / getNextScrollbackSeq)
 * blocks the event loop; ×~11 sessions during auto-resume = repeated freezes.
 *
 * This runs each underlying table read ONCE with an `IN (...)` clause and joins
 * the results in JS, returning per-id values that are byte-equivalent to calling
 * the individual functions. Returns a Map<requestedId, {
 *   identity,              // === getSessionIdentity(id)
 *   resolved,              // === resolveSession(id)
 *   latestCodexAgentSession, // === getLatestAgentSessionForCtm(ctmId,{provider:'codex',requireTranscript:true})
 *   title,                 // === getSessionTitleNew(id)
 *   scrollbackSeqSeed,     // === getNextScrollbackSeq(id)  (SEED ONLY)
 * }>.
 *
 * Read-through contract: callers MUST fall back to the live synchronous calls
 * on a cache miss; this batch is never authoritative.
 */
function batchRestoreIdentities(sessionIds) {
  const out = new Map();
  const requested = [];
  const seen = new Set();
  for (const raw of (Array.isArray(sessionIds) ? sessionIds : [])) {
    const id = String(raw || '').trim();
    if (id && !seen.has(id)) { seen.add(id); requested.push(id); }
  }
  if (!requested.length) return out;

  // ctm_sessions / agent_sessions are CORE; route to the core handle so this restore-path
  // read resolves post-flip (flag-off / pre-flip getDomainDb('core') === getDb()). The dead
  // scrollback_log read below is _tableExists-guarded and absent in every file, so it is
  // unaffected by the handle choice.
  const d = writeLock.getDomainDb('core');

  // 1. ctm_sessions WHERE id IN (...) — direct ctm matches.
  // (handle set above to the core domain — ctm_sessions/agent_sessions are core)
  const ctmById = new Map();
  {
    const ph = _sqlPlaceholders(requested.length);
    const rows = d.prepare(`SELECT * FROM ctm_sessions WHERE id IN (${ph})`).all(...requested);
    for (const row of rows) if (row && row.id) ctmById.set(String(row.id), row);
  }

  // 2. For requested ids that are NOT ctm ids, treat them as agent_session_ids
  //    and map back to their ctm_session_id (mirrors getSessionIdentity).
  const requestedAgentById = new Map(); // requestedId -> agent_sessions row (the requested agent)
  const nonCtmIds = requested.filter((id) => !ctmById.has(id));
  if (nonCtmIds.length) {
    const ph = _sqlPlaceholders(nonCtmIds.length);
    const rows = d.prepare(`SELECT * FROM agent_sessions WHERE agent_session_id IN (${ph})`).all(...nonCtmIds);
    for (const row of rows) {
      if (row && row.agent_session_id) requestedAgentById.set(String(row.agent_session_id), row);
    }
  }

  // 3. Resolve the ctm_session_id for every requested id, then fetch ALL agent
  //    rows for those ctm ids in one query and group/order them in JS.
  const ctmIdForRequested = new Map(); // requestedId -> ctmSessionId ('' if pure-agent w/ no ctm)
  const ctmIdsToLoadAgents = new Set();
  const ctmIdsToBackfill = new Set(); // ctm rows reachable only via an agent's ctm_session_id
  for (const id of requested) {
    if (ctmById.has(id)) {
      ctmIdForRequested.set(id, id);
      ctmIdsToLoadAgents.add(id);
      continue;
    }
    const reqAgent = requestedAgentById.get(id) || null;
    if (reqAgent && reqAgent.ctm_session_id) {
      const ctmSessionId = String(reqAgent.ctm_session_id);
      ctmIdForRequested.set(id, ctmSessionId);
      ctmIdsToLoadAgents.add(ctmSessionId);
      if (!ctmById.has(ctmSessionId)) ctmIdsToBackfill.add(ctmSessionId);
    } else {
      // requested id is unknown OR a bare agent row with no ctm link.
      ctmIdForRequested.set(id, '');
    }
  }

  // 3a. Backfill ctm rows that were only reachable through an agent mapping.
  if (ctmIdsToBackfill.size) {
    const ids = [...ctmIdsToBackfill];
    const ph = _sqlPlaceholders(ids.length);
    const rows = d.prepare(`SELECT * FROM ctm_sessions WHERE id IN (${ph})`).all(...ids);
    for (const row of rows) if (row && row.id) ctmById.set(String(row.id), row);
  }

  // 3b. One query for all agent rows across the involved ctm ids, grouped +
  //     ordered in JS to match _orderedAgentSessionsForCtm.
  const agentsByCtmId = new Map(); // ctmSessionId -> ordered agent rows
  if (ctmIdsToLoadAgents.size) {
    const ids = [...ctmIdsToLoadAgents];
    const ph = _sqlPlaceholders(ids.length);
    const rows = d.prepare(`SELECT * FROM agent_sessions WHERE ctm_session_id IN (${ph})`).all(...ids);
    for (const row of rows) {
      if (!row || !row.ctm_session_id) continue;
      const key = String(row.ctm_session_id);
      if (!agentsByCtmId.has(key)) agentsByCtmId.set(key, []);
      agentsByCtmId.get(key).push(row);
    }
    for (const list of agentsByCtmId.values()) list.sort(_compareOrderedAgentRowsDesc);
  }

  // 4. Scrollback seq seeds — one grouped read keyed by ctm_session_id. seq is
  //    keyed by the CTM tab id that handleCreate passes to getNextScrollbackSeq.
  //    Vestigial since schema v10 dropped scrollback_log (scrollback is file-based);
  //    skip when the table is absent so the batch read never throws.
  const scrollSeedByCtmId = new Map();
  if (writeLock._tableExists('scrollback_log')) {
    const ph = _sqlPlaceholders(requested.length);
    const rows = d.prepare(
      `SELECT ctm_session_id, COALESCE(MAX(chunk_seq), -1) + 1 AS next_seq
         FROM scrollback_log
        WHERE ctm_session_id IN (${ph}) AND typeof(chunk_seq) = 'integer'
        GROUP BY ctm_session_id`
    ).all(...requested);
    for (const row of rows) {
      if (row && row.ctm_session_id != null) {
        scrollSeedByCtmId.set(String(row.ctm_session_id), Number(row.next_seq || 0));
      }
    }
  }

  // 5. Assemble per-requested-id values, byte-equivalent to the live calls.
  for (const id of requested) {
    const ctmSessionId = ctmIdForRequested.get(id) || '';
    let ctm = ctmById.get(id) || (ctmSessionId ? (ctmById.get(ctmSessionId) || null) : null);
    let requestedAgent = requestedAgentById.get(id) || null;

    let identity = null;
    if (ctm || requestedAgent) {
      const resolvedCtmSessionId = ctmSessionId || (ctm ? String(ctm.id) : '');
      let agents;
      if (resolvedCtmSessionId) {
        agents = agentsByCtmId.get(resolvedCtmSessionId) || [];
      } else {
        agents = requestedAgent ? [requestedAgent] : [];
      }
      // Mirror getSessionIdentity: if the requested id is an agent id within the
      // ctm's agent list, mark it as the requested agent.
      if (!requestedAgent && id !== resolvedCtmSessionId) {
        requestedAgent = agents.find((a) => a && a.agent_session_id === id) || null;
      }
      const primaryAgent = requestedAgent || agents[0] || null;
      identity = {
        requested_id: id,
        requested_is_agent: !!(requestedAgent && requestedAgent.agent_session_id === id),
        ctm_session_id: resolvedCtmSessionId || id,
        ctm: ctm || null,
        agents,
        primaryAgent,
        primary_agent_session_id: primaryAgent ? primaryAgent.agent_session_id : '',
        agent_session_ids: _agentSessionIdsFromRows(agents),
      };
    }

    // resolved === resolveSession(id): only when identity.ctm is present.
    const resolved = (identity && identity.ctm)
      ? _mergeCtmAgent(identity.ctm, identity.primaryAgent, identity.agents)
      : null;

    // latestCodexAgentSession === getLatestAgentSessionForCtm(resolved.id, {provider:'codex', requireTranscript:true})
    // Only meaningful when a resolved ctm session exists (the codex branch keys
    // off resolved.id). Mirror that function's filtering against the ordered list.
    let latestCodexAgentSession = null;
    if (resolved && resolved.id) {
      const agents = agentsByCtmId.get(String(resolved.id)) || [];
      for (const row of agents) {
        if (!row || !row.agent_session_id) continue;
        const rowProvider = S.normalizeAgentType(row.provider || '');
        if (rowProvider && rowProvider !== 'codex') continue;
        if (Number(row.file_size || 0) <= 0 && !String(row.jsonl_path || '').trim()) continue;
        latestCodexAgentSession = row;
        break;
      }
    }

    // title === getSessionTitleNew(id): ctm row's title/user_renamed (resolved
    // via agent mapping when needed), null when no title.
    let title = null;
    const titleCtm = ctmById.get(id) || (ctmSessionId ? ctmById.get(ctmSessionId) : null) || null;
    if (titleCtm && titleCtm.title) {
      title = { title: titleCtm.title, userRenamed: !!titleCtm.user_renamed };
    }

    // scrollbackSeqSeed === getNextScrollbackSeq(id): keyed by the requested id
    // (the CTM tab id). Missing group => 0 (COALESCE(MAX,-1)+1 over no rows).
    const scrollbackSeqSeed = scrollSeedByCtmId.has(id) ? scrollSeedByCtmId.get(id) : 0;

    out.set(id, {
      identity,
      resolved,
      latestCodexAgentSession,
      title,
      scrollbackSeqSeed,
    });
  }

  return out;
}

// the SET of ids from `ids` for which
// `getStartupTask(id) || getSessionIdentity(id)` is truthy today — the scrollback orphan
// sweep's existence question, answered once per tick instead of two lookups per file.
// The three membership sources are exactly those two functions':
//   SELECT id FROM ctm_sessions WHERE id IN (...)             -- getSessionIdentity's ctm match
//   SELECT agent_session_id FROM agent_sessions WHERE agent_session_id IN (...)
//                                                            -- getSessionIdentity returns non-null
//                                                               for a bare agent id (no ctm row)
//   SELECT * FROM startup_tasks WHERE ctm_session_id IN (...) -- getStartupTask, filtered by the same
//                                                               _startupTaskRestorable(row, {})
// Chunked at 500 ids per query (3 prepares per chunk, so ⌈n/500⌉×3 total — never per id), on the
// core handle both functions use. Blank ids are dropped, ids are deduped, empty input returns an
// empty Set without touching the DB. ctm_session_id is startup_tasks' PRIMARY KEY, so "any passing
// row" is exactly getStartupTask's single-row read.
const EXISTING_SESSION_IDS_CHUNK = 500;
function existingSessionIds(ids) {
  const out = new Set();
  const requested = [];
  const seen = new Set();
  for (const raw of (Array.isArray(ids) ? ids : [])) {
    const id = String(raw == null ? '' : raw).trim();
    if (id && !seen.has(id)) { seen.add(id); requested.push(id); }
  }
  if (!requested.length) return out;
  const d = writeLock.getDomainDb('core');
  for (let start = 0; start < requested.length; start += EXISTING_SESSION_IDS_CHUNK) {
    const chunk = requested.slice(start, start + EXISTING_SESSION_IDS_CHUNK);
    const ph = _sqlPlaceholders(chunk.length);
    for (const row of d.prepare(`SELECT id FROM ctm_sessions WHERE id IN (${ph})`).all(...chunk)) {
      if (row && row.id) out.add(String(row.id));
    }
    for (const row of d.prepare(`SELECT agent_session_id FROM agent_sessions WHERE agent_session_id IN (${ph})`).all(...chunk)) {
      if (row && row.agent_session_id) out.add(String(row.agent_session_id));
    }
    for (const row of d.prepare(`SELECT * FROM startup_tasks WHERE ctm_session_id IN (${ph})`).all(...chunk)) {
      if (!row || !row.ctm_session_id) continue;
      if (updateStartup._startupTaskRestorable(row, {})) out.add(String(row.ctm_session_id));
    }
  }
  return out;
}
exports.recordLeadRouteLaunchOwnership = recordLeadRouteLaunchOwnership;
exports.autoTagAllPrompts = autoTagAllPrompts;
exports.invalidateSessionCachesForIds = invalidateSessionCachesForIds;
exports.cleanupOrphanScrollbackIdentities = cleanupOrphanScrollbackIdentities;
exports.deleteAgentSessionForCtm = deleteAgentSessionForCtm;
exports.reapGhostSessions = reapGhostSessions;
exports._sanitizeFtsQuery = _sanitizeFtsQuery;
exports.ftsSearchPrompts = ftsSearchPrompts;
exports.upsertSkillUsage = upsertSkillUsage;
exports.listSkillUsage = listSkillUsage;
exports._orderedAgentSessionsForCtm = _orderedAgentSessionsForCtm;
exports._agentSessionIdsFromRows = _agentSessionIdsFromRows;
exports._sqlPlaceholders = _sqlPlaceholders;
exports._deleteRowsBySessionIds = _deleteRowsBySessionIds;
exports._deleteRowsByCtmSessionId = _deleteRowsByCtmSessionId;
exports._cleanupDetachedProviderChildCtmSession = _cleanupDetachedProviderChildCtmSession;
exports.detachPromotedProviderChildSessions = detachPromotedProviderChildSessions;
exports.migrateToV8 = migrateToV8;
exports._defaultMigrationSteps = _defaultMigrationSteps;
exports._resetMigrationStepsForTests = _resetMigrationStepsForTests;
exports.listSmartRoutingSummaries = listSmartRoutingSummaries;
exports.getLatestAgentSessionForCtm = getLatestAgentSessionForCtm;
exports.getSessionIdentity = getSessionIdentity;
exports.selectSessionTokensRow = selectSessionTokensRow;
exports.getSessionTokens = getSessionTokens;
exports.getSessionConversationSourceIds = getSessionConversationSourceIds;
exports._orderedAgentSortKey = _orderedAgentSortKey;
exports._compareOrderedAgentRowsDesc = _compareOrderedAgentRowsDesc;
exports.normalizeDbCreatedAt = normalizeDbCreatedAt;
exports._mergeCtmAgent = _mergeCtmAgent;
exports.resolveSession = resolveSession;
exports.batchRestoreIdentities = batchRestoreIdentities;
exports.existingSessionIds = existingSessionIds;

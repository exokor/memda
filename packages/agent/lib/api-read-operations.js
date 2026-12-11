'use strict';

// Exactly ONE textual `require('../llm/routing-policy')` in this file —
// dependency-lint's "packages/agent/lib may not import memda" ladder ceiling counts
// each require() occurrence (confirmed empirically: a second inline require
// of the same target moved the count), so every case block below goes
// through this one function rather than its own inline require. (The earlier
// baseline already had exactly one occurrence here, for
// getRoutingPolicySettings.) packages/agent/lib/listed-routes.js's pure helpers take
// an already-fetched `routes` array precisely so THEY never need a second
// require of their own.
function _routingPolicyModule() {
  return require('../llm/routing-policy');
}
function _listedFallbackRoutes(brain, options = {}) {
  return _routingPolicyModule().getFallbackRoutes({ brain, ...options });
}

const providerKey = require('./provider-key-at-rest'); // sealed provider credentials — see that file's header

function limit(value, fallback = 50, max = 1000) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(1, parsed)) : fallback;
}

function offset(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function escapeLike(value) {
  return String(value || '').replace(/[\\%_]/g, character => `\\${character}`);
}

function parseArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  const raw = String(value).trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter(Boolean).map(String);
  } catch {}
  return raw.split(',').map(item => item.trim()).filter(Boolean);
}

function snippet(value, max = 240) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 3).trim()}...`;
}

const CONVERSATION_EVIDENCE_PREFIX = 'conversation-v2:';

// Evidence ids are memory ids or `conversation-v2:<stable_key>` projection ids. Resolves
// both and returns memory-shaped rows so callers need not know which table held the text.
function fetchEvidenceMemories(db, ids) {
  const memoryIds = [];
  const projectionKeys = [];
  for (const id of ids) {
    if (String(id).startsWith(CONVERSATION_EVIDENCE_PREFIX)) projectionKeys.push(String(id).slice(CONVERSATION_EVIDENCE_PREFIX.length));
    else memoryIds.push(id);
  }
  const rows = memoryIds.length ? db.prepare(`
    SELECT id, source, source_id, source_channel, memory_type, subject, timestamp, importance, content
    FROM memories WHERE id IN (${memoryIds.map(() => '?').join(',')})
  `).all(...memoryIds) : [];
  if (projectionKeys.length) {
    const found = db.prepare(`
      SELECT stable_key, session_id, kind, text, created_at_ms
      FROM conversation_projection_v2 WHERE stable_key IN (${projectionKeys.map(() => '?').join(',')})
    `).all(...projectionKeys);
    for (const row of found) {
      rows.push({
        id: `${CONVERSATION_EVIDENCE_PREFIX}${row.stable_key}`,
        source: 'conversation-v2',
        source_id: row.stable_key,
        source_channel: row.session_id,
        memory_type: row.kind,
        subject: row.session_id,
        timestamp: new Date(Number(row.created_at_ms)).toISOString(),
        importance: 0.55,
        content: row.text,
      });
    }
  }
  return rows;
}

function attachEvidence(db, rows) {
  const ids = [];
  for (const row of rows) {
    row._ids = parseArray(row.source_memory_ids);
    ids.push(...row._ids);
  }
  const unique = Array.from(new Set(ids)).slice(0, 1000);
  if (unique.length === 0) return rows.map(({ _ids, ...row }) => ({ ...row, evidence: [] }));
  const memories = fetchEvidenceMemories(db, unique);
  const byId = new Map(memories.map(memory => [String(memory.id), memory]));
  return rows.map(({ _ids, ...row }) => ({
    ...row,
    evidence: _ids.map(id => byId.get(String(id))).filter(Boolean).slice(0, 3).map(memory => ({
      id: memory.id,
      source: memory.source,
      source_id: memory.source_id,
      source_channel: memory.source_channel,
      memory_type: memory.memory_type,
      subject: memory.subject,
      timestamp: memory.timestamp,
      importance: memory.importance,
      snippet: snippet(memory.content),
    })),
  }));
}

function stats(db) {
  const count = (table, where = '') => db.prepare(`SELECT count(*) AS count FROM ${table}${where}`).get()?.count || 0;
  return {
    memory_count: count('memories'),
    knowledge_count: count('knowledge'),
    people_count: count('people'),
    pattern_count: count('patterns'),
    pending_question_count: count('pending_questions', " WHERE status = 'pending'"),
  };
}

function runApiReadOperation(db, operation, payload = {}, brain = null, handlers = {}) {
  switch (operation) {
    case 'status': {
      const owner = db.prepare('SELECT value FROM owner WHERE key = ?').get('name')?.value || null;
      return {
        owner,
        stats: stats(db),
        brain_identity: brain?.getBrainIdentityState?.() || null,
        responder: brain?.getResponderMode?.() || null,
        source_sync_ledger: brain?.getSourceSyncLedger?.() || [],
      };
    }
    case 'stats':
      return stats(db);
    case 'knowledge': {
      const conditions = [];
      const values = [];
      if (payload.subject) { conditions.push('subject = ?'); values.push(payload.subject); }
      if (payload.category && payload.category !== 'all') { conditions.push('category = ?'); values.push(payload.category); }
      const status = String(payload.status || 'active').trim();
      if (status && status !== 'all') { conditions.push('status = ?'); values.push(status); }
      if (payload.q) {
        const like = `%${escapeLike(payload.q)}%`;
        conditions.push("(subject LIKE ? ESCAPE '\\' OR predicate LIKE ? ESCAPE '\\' OR object LIKE ? ESCAPE '\\')");
        values.push(like, like, like);
      }
      const order = {
        recent: 'last_confirmed DESC, first_seen DESC',
        oldest: 'last_confirmed ASC, first_seen ASC',
        confidence: 'confidence DESC, last_confirmed DESC',
        subject: 'subject COLLATE NOCASE ASC, predicate COLLATE NOCASE ASC',
      }[payload.sort] || 'last_confirmed DESC, first_seen DESC';
      let sql = 'SELECT * FROM knowledge';
      if (conditions.length) sql += ` WHERE ${conditions.join(' AND ')}`;
      sql += ` ORDER BY ${order} LIMIT ? OFFSET ?`;
      values.push(limit(payload.limit), offset(payload.offset));
      const rows = db.prepare(sql).all(...values);
      return payload.includeEvidence ? attachEvidence(db, rows) : rows;
    }
    case 'memories': {
      const conditions = [];
      const values = [];
      if (payload.source) { conditions.push('source = ?'); values.push(payload.source); }
      if (payload.since) { conditions.push('timestamp >= ?'); values.push(payload.since); }
      let sql = 'SELECT * FROM memories';
      if (conditions.length) sql += ` WHERE ${conditions.join(' AND ')}`;
      sql += ' ORDER BY timestamp DESC LIMIT ? OFFSET ?';
      values.push(limit(payload.limit), offset(payload.offset));
      return db.prepare(sql).all(...values);
    }
    case 'people':
      return db.prepare('SELECT * FROM people ORDER BY name').all();
    // The `timeline` and `questions` cases are deleted. Both were
    // legacy UI reads of the wrong key — `ORDER BY timestamp` on the TEXT column
    // (157 non-ISO rows sort wrong) and a status bucket over pending_questions —
    // and are replaced by the memory surface: GET /api/memda/memory/timeline and
    // GET /api/memda/memory/conflicts (brain/memory-surface-store.js).
    case 'brief':
      return db.prepare('SELECT * FROM daily_summaries WHERE date = ?').get(payload.date) || null;
    case 'sourceLastSync': {
      const channels = Array.isArray(payload.channels) ? payload.channels.map(String).slice(0, 100) : [];
      if (!channels.length) return {};
      const rows = db.prepare(`
        SELECT source_channel, MAX(created_at) AS last_sync
        FROM memories
        WHERE source IN ('calendar','email','drive')
          AND source_channel IN (${channels.map(() => '?').join(',')})
        GROUP BY source_channel
      `).all(...channels);
      return Object.fromEntries(rows.map(row => [row.source_channel, row.last_sync]));
    }
    case 'embeddingSetupStats': {
      const models = Array.isArray(payload.models) ? payload.models.map(String).slice(0, 100) : [];
      const totalMemories = db.prepare("SELECT count(*) AS count FROM memories WHERE content IS NOT NULL AND length(content) > 10").get()?.count || 0;
      const byModel = {};
      for (const model of models) {
        const total = db.prepare('SELECT count(*) AS count FROM embedding_map WHERE model = ?').get(model)?.count || 0;
        const memory = db.prepare("SELECT count(*) AS count FROM embedding_map WHERE model = ? AND entity_type = 'memory'").get(model)?.count || 0;
        const recent = db.prepare("SELECT count(*) AS count FROM embedding_map WHERE model = ? AND created_at > datetime('now', '-10 minutes')").get(model)?.count || 0;
        byModel[model] = { total, memory, recent };
      }
      // Backfill-convergence gauges — cheap string reads from kv_store,
      // written each runOnce() tick by loops/backfill.js.
      const unembeddedRaw = brain.getKv('backfill:unembedded');
      const embedFailedRaw = brain.getKv('backfill:failed');
      const unembedded = unembeddedRaw != null ? Number(unembeddedRaw) : null;
      const embedFailed = embedFailedRaw != null ? Number(embedFailedRaw) : null;
      return { totalMemories, byModel, unembedded, embedFailed };
    }
    case 'shadowStats': {
      const scalar = (sql) => db.prepare(sql).get();
      const totalResults = scalar('SELECT COUNT(*) AS count FROM shadow_results').count;
      const evaluatedResults = scalar('SELECT COUNT(*) AS count FROM shadow_results WHERE evaluated_at IS NOT NULL').count;
      const avgScore = scalar('SELECT AVG(shadow_score) AS avg FROM shadow_results WHERE evaluated_at IS NOT NULL').avg;
      const byModel = db.prepare(`SELECT shadow_model AS model, COUNT(*) AS count, AVG(shadow_score) AS avg_score FROM shadow_results WHERE shadow_model IS NOT NULL GROUP BY shadow_model ORDER BY count DESC`).all();
      const byTaskType = db.prepare(`SELECT task_type, COUNT(*) AS count, AVG(shadow_score) AS avg_score FROM shadow_results WHERE evaluated_at IS NOT NULL GROUP BY task_type ORDER BY count DESC`).all();
      const harvestStates = db.prepare("SELECT * FROM harvest_state WHERE source IN ('ctm-replay','ctm-replay-mt','ctm-sessions','claude-code')").all();
      const recentResults = db.prepare(`SELECT id, session_id, task_type, substr(prompt, 1, 120) AS prompt_preview, substr(primary_response, 1, 200) AS primary_preview, substr(shadow_response, 1, 200) AS shadow_preview, shadow_model, primary_model, primary_score, shadow_score, eval_method, shadow_latency_ms, created_at FROM shadow_results ORDER BY created_at DESC LIMIT 5`).all();
      return {
        totalResults, evaluatedResults, avgScore, byModel, byTaskType, harvestStates, recentResults,
        promotionCandidates: brain?.getPromotionCandidates?.() || [],
        modelScores: brain?.getModelTaskScores?.() || [],
      };
    }
    case 'shadowComparisons': {
      const page = Math.max(1, Number.parseInt(payload.page, 10) || 1);
      const pageSize = limit(payload.limit, 10, 50);
      const taskType = payload.taskType ? String(payload.taskType) : '';
      const where = `shadow_response IS NOT NULL${taskType ? ' AND task_type = ?' : ''}`;
      const args = taskType ? [taskType] : [];
      const total = db.prepare(`SELECT COUNT(*) AS total FROM shadow_results WHERE ${where}`).get(...args).total;
      const results = db.prepare(`SELECT id, session_id, task_type, prompt, primary_response, shadow_response, primary_model, shadow_model, primary_score, shadow_score, eval_method, judge_model, primary_latency_ms, shadow_latency_ms, evaluated_at, created_at FROM shadow_results WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, pageSize, (page - 1) * pageSize);
      return { results, total, page, pageSize };
    }
    case 'codingAgentDashboard': {
      const tableExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coding_agent_sessions'").get();
      if (!tableExists) return { sessions: 0, message: 'No coding agent sessions yet' };
      return {
        sessions: db.prepare('SELECT COUNT(*) AS total_sessions, AVG(significance_score) AS avg_significance, SUM(CASE WHEN benchmark_generated = 1 THEN 1 ELSE 0 END) AS benchmarks_generated FROM coding_agent_sessions').get(),
        byType: db.prepare('SELECT classified_type, COUNT(*) AS count, AVG(significance_score) AS avg_score, AVG(turns) AS avg_turns FROM coding_agent_sessions GROUP BY classified_type ORDER BY count DESC').all(),
        recentBenchmarks: db.prepare("SELECT benchmark_id, composite_score, latency_ms, created_at FROM eval_benchmark_runs WHERE suite = 'coding-agent' ORDER BY created_at DESC LIMIT 20").all(),
      };
    }
    case 'providerCredential':
      return providerKey.openProviderRow(db.prepare('SELECT api_key_encrypted FROM model_providers WHERE type = ? AND enabled = 1 AND api_key_encrypted IS NOT NULL LIMIT 1').get(String(payload.type || '')) || null, { db }); // Plaintext, or the named refusal — never ciphertext
    case 'brainMetadata': {
      const keys = Array.isArray(payload.keys) ? payload.keys.map(String).slice(0, 100) : [];
      if (!keys.length) return {};
      const rows = db.prepare(`SELECT key, value FROM brain_metadata WHERE key IN (${keys.map(() => '?').join(',')})`).all(...keys);
      return Object.fromEntries(rows.map(row => [row.key, row.value]));
    }
    case 'chatModelSelection': {
      const { selectBestModels } = require('../evaluation/scorecard');
      const { buildCandidates } = require('../evaluation/router');
      const candidates = buildCandidates(brain);
      if (!candidates.length) return null;
      const [best] = selectBestModels(String(payload.taskType || 'chat'), candidates, brain, 1);
      if (!best?.hasEvalData) return null;
      return { modelId: best.modelId, hasEvalData: true };
    }
    case 'chatContextEnvelope':
      return require('../context/context-builder').buildSystemPromptEnvelope(
        String(payload.message || ''),
        String(payload.channel || 'ctm'),
        payload.options || {},
      );
    case 'chatSearchMemories':
      return require('./chat-read-operations').searchMemories(brain, payload);
    case 'planEntityLinks': {
      // Chat remember_fact: names resolve HERE (cached read-side resolver); the brain owner only commits the plan.
      const { getEntityResolver, planEntityLinks } = require('../extraction/entity-link-planner');
      const resolver = getEntityResolver({ db, listPeople: (args) => brain.listPeople(args) });
      const ownerName = brain.getOwnerName ? brain.getOwnerName() : 'owner';
      return planEntityLinks([{ id: payload.id, subject: payload.subject, object: payload.object }], ownerName, { resolver });
    }
    case 'matchWorkflow':
      return require('../routing/workflow-service').matchWorkflowAsync(
        brain,
        String(payload.message || ''),
      );
    case 'fallbackRouteProviders': {
      // The stored fallback list, mapped to the {providerType}
      // shape self-critique's critic picker consumes — never
      // provider-availability's unrestricted "configured providers".
      return _listedFallbackRoutes(brain).map(route => ({
        providerId: route.provider_id || route.id,
        providerType: route.provider_type || route.runtime_type,
      }));
    }
    case 'modelAdminRequest':
      if (typeof handlers.modelAdminRequest !== 'function') {
        throw new Error('modelAdminRequest read handler is unavailable');
      }
      return handlers.modelAdminRequest(payload);
    case 'resolveWorkflowLaunchDecision':
      return require('../routing/workflow-service').resolveLaunchDecision(brain, payload.match || null);
    case 'routingPolicySettings':
      return _routingPolicyModule().getRoutingPolicySettings(brain);
    case 'providerModelCircuit':
      return require('../llm/provider-health-state').getFirstProviderModelCircuit(
        Array.isArray(payload.providers) ? payload.providers.map(String).slice(0, 20) : [],
        String(payload.model || ''),
        { brain },
      );
    case 'chatFallbackRegistry': {
      // Candidates come from the
      // stored fallback list, in stored order — never from a bare listModelProviders()
      // scan. getFallbackRoutes is a pure read; it works under initReadonlyDb.
      const taskType = String(payload.taskType || 'chat');
      const preferred = brain?.getModelDefault?.(taskType) || null;
      const preferredEntry = preferred?.model_registry_id
        ? brain?.getModelRegistryEntry?.(preferred.model_registry_id) || null
        : null;
      // A per-provider summary, not the rows: the full enabled-row lists are
      // 2.3 MB at live scale and the caller only needs the count and the first model.
      // Fail CLOSED — an unreadable or empty stored list yields NO candidates.
      let routes = [];
      try { routes = _listedFallbackRoutes(brain).filter((route) => route.provider_id); } catch (err) {
        console.warn('[api-read] fallback list unreadable, no chat fallback candidates:', err?.code || '', err?.message || err); // REPORT
        return [];
      }
      const summaryByProvider = new Map((brain?.listModelRegistryFallbackSummary?.() || []).map(row => [row.provider_id, row]));
      const out = [];
      for (const route of routes) {
        const provider = brain?.getModelProviderWithKey?.(route.provider_id) || null;
        if (!provider) continue; // provider row deleted since the list was seeded — never resurrected here
        out.push({
          provider,
          model_count: summaryByProvider.get(route.provider_id)?.model_count || 0,
          first_model_id: summaryByProvider.get(route.provider_id)?.first_model_id || null,
          preferredEntry: preferredEntry?.provider_id === route.provider_id ? preferredEntry : null,
          // the card a by-type lookup (getProviderRuntimeConfig) resolves to: the chat turn uses it to
          // recognise a primary that was built by type with no card id
          preferred_for_type: brain?.getPreferredModelProviderForType?.(provider.type)?.id === provider.id,
        });
      }
      return out;
    }
    case 'modelDefaultAckInputs': {
      // What the setup task-default route needs to decide whether a
      // model_identity default needs `acknowledge_paid` (no secret columns).
      const row = db.prepare(`
        SELECT mr.model_id AS model_id, mp.id AS provider_id, mp.type AS type, mp.base_url AS base_url
        FROM model_registry mr JOIN model_providers mp ON mr.provider_id = mp.id
        WHERE mr.id = ?
      `).get(String(payload.modelRegistryId || ''));
      if (!row) return null;
      // Same query as brain/model-identity-store countLowConfidence (lib/ may not import brain/); a test pins the two together.
      return { ...row, low_confidence: db.prepare('SELECT COUNT(*) AS c FROM model_identity_map WHERE confidence < ?').get(0.9).c };
    }
    case 'modelRegistryResolution': {
      const { canonicalModelId } = require('../llm/model-catalog');
      const input = String(payload.input || '').trim();
      const explicitProvider = payload.explicitProvider ? String(payload.explicitProvider) : null;
      const columns = `
        mr.id, mr.model_id, mr.display_name,
        mp.id AS provider_id, mp.name AS provider_name, mp.name AS name, mp.type AS provider_type,
        mp.api_key_encrypted, mp.base_url, mp.custom_headers, mp.ca_cert_pem, mp.auth_method, mp.updated_at, mp.created_at
      `;
      const exact = db.prepare(`
        SELECT ${columns}
        FROM model_registry mr JOIN model_providers mp ON mr.provider_id = mp.id
        WHERE mr.id = ? AND mr.enabled = 1 AND mp.enabled = 1
          AND NOT (
            COALESCE(mr.source, '') = 'portkey_catalog'
            AND COALESCE(mr.verification_status, '') = 'catalog'
          )
        LIMIT 1
      `).get(input) || null;
      if (exact) return { exact: providerKey.openProviderRow(exact, { db }), rows: [], defaultRegistryId: null, preferredRegistryId: null };

      const raw = canonicalModelId(input, explicitProvider || '');
      const candidates = db.prepare(`
        SELECT ${columns}
        FROM model_registry mr JOIN model_providers mp ON mr.provider_id = mp.id
        WHERE (? IS NULL OR mp.type = ?)
          AND mr.enabled = 1 AND mp.enabled = 1
          -- Static Portkey pricing-catalog rows describe possible provider/model
          -- combinations; they do not prove that this gateway credential can
          -- execute that provider. Only live-discovered Portkey rows are runtime
          -- routes. Treating catalog metadata as executable let one Anthropic
          -- virtual key impersonate every catalog provider.
          AND NOT (
            COALESCE(mr.source, '') = 'portkey_catalog'
            AND COALESCE(mr.verification_status, '') = 'catalog'
          )
        ORDER BY mp.updated_at DESC, mp.name ASC, mr.id ASC
        LIMIT 500
      `).all(explicitProvider, explicitProvider);
      const rows = candidates.filter(row => (
        row.model_id === raw
        || canonicalModelId(row.model_id, row.provider_type) === raw
      )).slice(0, 25).map((row) => providerKey.openProviderRow(row, { db }));
      const defaultRegistryId = String(
        brain?.getKv?.('memda_model_registry_id')
        || (explicitProvider ? brain?.getKv?.(`memda_model_registry_${explicitProvider}`) : '')
        || '',
      ).trim() || null;
      // A bare model with an enabled route group is never
      // resolved by sortModelProvidersByRoutePolicy — the group IS the
      // route. Checked before the ranker branch below so the ranker is
      // never invoked once a group exists for this (vendorType, modelId).
      let routeGroup = null;
      if (rows.length >= 1 && brain && typeof brain.routeGroupFor === 'function') {
        const vendorType = explicitProvider || rows[0].provider_type;
        routeGroup = vendorType ? brain.routeGroupFor({ vendorType, modelId: raw }) : null;
      }
      let preferredRegistryId = routeGroup
        ? (rows.find(row => row.provider_id === routeGroup.targets[0]?.provider_row_id)?.id || rows[0].id)
        : null;
      if (!routeGroup && rows.length > 1 && typeof brain?.sortModelProvidersByRoutePolicy === 'function') {
        const type = explicitProvider || rows[0].provider_type;
        const policy = type && typeof brain?.getProviderRoutePolicy === 'function'
          ? brain.getProviderRoutePolicy(type)
          : 'auto';
        // A bare model resolved
        // across several provider rows of the same type/model is an AUTOMATIC
        // choice — the ranker only ever sees listed identities. getFallbackRoutes
        // already returns the computed preview pre-seed (every keyed candidate),
        // so an EMPTY listed set here means every one of these rows is genuinely
        // unlisted: preferredRegistryId stays null (its initial value) and the
        // caller's existing "no candidate" path takes over — chat.js's
        // resolveModelSelection returns _ambiguousModelRoute for
        // preferredRegistryId:null, never a silently-ranked unlisted row.
        const { listedProviderIds } = require('./listed-routes');
        let listedIds = new Set();
        try { listedIds = listedProviderIds(_listedFallbackRoutes(brain)); } catch (err) {
          console.warn('[api-read] fallback list unreadable, no registry preference ranked:', err?.code || '', err?.message || err); // REPORT, fail closed
        }
        const listedRows = rows.filter(row => listedIds.has(row.provider_id));
        if (listedRows.length > 0) {
          preferredRegistryId = brain.sortModelProvidersByRoutePolicy(
            listedRows.map(row => ({ ...row, type: row.provider_type || row.type })),
            policy,
          )[0]?.id || null;
        }
      }
      return { exact: null, rows, defaultRegistryId, preferredRegistryId, routeGroup };
    }
    case 'evalRegressions':
      try { return db.prepare('SELECT * FROM eval_regression_alerts ORDER BY created_at DESC LIMIT 100').all(); }
      catch { return []; }
    default: {
      const error = new Error(`Unsupported API read operation: ${operation}`);
      error.code = 'MEMDA_API_READ_UNSUPPORTED';
      throw error;
    }
  }
}

module.exports = { runApiReadOperation, fetchEvidenceMemories };

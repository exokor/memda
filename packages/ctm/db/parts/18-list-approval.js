const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const crypto = require('crypto');
const _APPROVAL_RESULT_RESUMED = 1;
const _APPROVAL_RESULT_ORPHANED = 2;
const _APPROVAL_RESULT_PERSIST_REFUSED = 4;
const _ACTIVE_APPROVAL_MAX = 1000;
const _APPROVAL_OBS_INSERT_SQL = `
    INSERT OR IGNORE INTO approval_observations (
      session_id,
      provider_id,
      source,
      raw_detected,
      gated,
      gate_reason,
      parse_status,
      policy_decision,
      decided_by,
      keystroke_status,
      screen_fingerprint
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;



// Returns
// { timesMatched, label, autoLearnedSource } after the increment so a caller can detect a
// volume-notice threshold crossing (oldCount = timesMatched - 1) without a second round trip
// or new counter storage — the crossing state lives entirely in this column. Every prior
// caller discarded the return value, so widening it from void is backward compatible.
function incrementApprovalRuleMatch(id) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.getDomainDb('core');
  d.prepare("UPDATE approval_rules SET times_matched = times_matched + 1, updated_at = datetime('now') WHERE id = ?").run(id);
  S._settingsShadow.recordWrite('incrementApprovalRuleMatch', [id], { primaryStart });
  const row = d.prepare('SELECT times_matched, label, auto_learned_source FROM approval_rules WHERE id = ?').get(id);
  return row
    ? { timesMatched: row.times_matched, label: row.label, autoLearnedSource: row.auto_learned_source }
    : null;
}

function _approvalCategory(value, allowed, fallback = '') {
  const candidate = String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 64);
  return allowed.has(candidate) ? candidate : fallback;
}

function _approvalOptionFlags(options) {
  let flags = 0;
  for (const option of Array.isArray(options) ? options : []) {
    flags |= S._APPROVAL_OPTION_BITS[String(option || '')] || 0;
  }
  return flags;
}

function _approvalDigest(value) {
  const text = String(value || '');
  if (!text) return '';
  return /^[a-f0-9]{64}$/i.test(text)
    ? text.toLowerCase()
    : crypto.createHash('sha256').update(text).digest('hex');
}

function _approvalActionAllowed(flags, action) {
  const bit = S._APPROVAL_OPTION_BITS[String(action || '')] || 0;
  return bit !== 0 && (Number(flags) & bit) === bit;
}

function _pruneActiveApprovalContexts(now = Date.now()) {
  for (const [id, context] of S._activeApprovalContextsById) {
    if (now - Number(context.remembered_at || 0) <= S._ACTIVE_APPROVAL_TTL_MS) continue;
    S._activeApprovalContextsById.delete(id);
    if (context.memda_request_id) S._activeApprovalIdByRequest.delete(context.memda_request_id);
  }
  while (S._activeApprovalContextsById.size > _ACTIVE_APPROVAL_MAX) {
    const oldestId = S._activeApprovalContextsById.keys().next().value;
    const context = S._activeApprovalContextsById.get(oldestId);
    S._activeApprovalContextsById.delete(oldestId);
    if (context?.memda_request_id) S._activeApprovalIdByRequest.delete(context.memda_request_id);
  }
}

function _rememberActiveApprovalContext(id, input = {}) {
  if (String(input.decision || '') !== 'escalated') return;
  const rowId = Number(id);
  if (!Number.isSafeInteger(rowId) || rowId <= 0) return;
  const requestId = String(input.memdaRequestId || '');
  const context = {
    remembered_at: Date.now(),
    session_id: String(input.sessionId || ''),
    memda_request_id: requestId,
    tool_name: String(input.toolName || ''),
    command_summary: String(input.commandSummary || ''),
    full_context: String(input.fullContext || ''),
    warning_text: String(input.warning || ''),
    reasoning: String(input.reasoning || ''),
    command_signature: String(input.commandSignature || ''),
    tool_call_id: String(input.toolCallId || ''), reason_code: String(input.reasonCode || ''), result_reason: String(input.resultReason || ''),
    wire_hashes: { intentHash: String(input.intentHash || ''), actionHash: String(input.actionHash || ''), planHash: String(input.planHash || '') },
  };
  S._activeApprovalContextsById.delete(rowId);
  S._activeApprovalContextsById.set(rowId, context);
  if (requestId) S._activeApprovalIdByRequest.set(requestId, rowId);
  _pruneActiveApprovalContexts(context.remembered_at);
}

function _forgetActiveApprovalContext(idOrRequest) {
  let rowId = Number(idOrRequest);
  if (!Number.isSafeInteger(rowId) || rowId <= 0) {
    rowId = S._activeApprovalIdByRequest.get(String(idOrRequest || ''));
  }
  if (!rowId) return;
  const context = S._activeApprovalContextsById.get(rowId);
  S._activeApprovalContextsById.delete(rowId);
  if (context?.memda_request_id) S._activeApprovalIdByRequest.delete(context.memda_request_id);
}

function _approvalRowWithActiveContext(row) {
  if (!row || row.decision !== 'escalated') return row;
  const context = S._activeApprovalContextsById.get(Number(row.id));
  return context ? { ...row, ...context } : row;
}

function overlayActiveApprovalRows(rows) {
  return (Array.isArray(rows) ? rows : []).map(_approvalRowWithActiveContext);
}

function addApprovalDecision(input = {}) {
  const {
    sessionId, decision, decidedBy, ruleId, permRuleId, riskLevel, memdaRequestId, memdaSessionId,
    permissionSchemaVersion = 1, permissionContextId = '', turnId = '', providerTurnId = '',
    runtimeTurnId = '', actionHash = '', planHash = '', intentHash = '', intentRevision = 0,
    approvalOptions = [], reasonCode = '', policyRevision = '', analysisRevision = '', stateRevision = 1, resultReason = '',
  } = input;
  const db = writeLock.getDomainDb('telemetry');
  return db.transaction(() => {
    const durableIntentHash = _approvalDigest(intentHash);
    if (durableIntentHash) {
      const existing = db.prepare('SELECT id FROM approval_decisions WHERE intent_hash = ?').get(durableIntentHash);
      if (existing) {
        _rememberActiveApprovalContext(existing.id, input);
        return existing.id;
      }
    }
    const result = db.prepare(
      `INSERT INTO approval_decisions
       (session_id,decision,decided_by,rule_id,perm_rule_id,risk_level,memda_request_id,memda_session_id,
        permission_schema_version,permission_context_id,turn_id,provider_turn_id,runtime_turn_id,
        action_hash,plan_hash,intent_hash,intent_revision,approval_option_flags,reason_code,policy_revision,analysis_revision,state_revision,result_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      String(sessionId || ''),
      _approvalCategory(decision, new Set(['escalated', 'approved', 'denied', 'dismissed', 'expired']), 'escalated'),
      _approvalCategory(decidedBy, new Set([
        'ai', 'ai-rescue', 'approval-agent', 'blocklist', 'heuristic', 'heuristic-rescue', 'kernel',
        'mobile', 'other', 'permission-rules', 'policy', 'posture', 'queue_policy', 'rescue-monitor',
        'rescue-rule', 'rescue-unresolved', 'system', 'timeout', 'user', 'user-deny', 'user-deny-durable',
        'user-memda', 'verifier', 'memda', 'user-allow', 'rule', 'read-only', 'in-scope-write', 'auto',
      ]), 'other'),
      ruleId || null,
      permRuleId || null,
      _approvalCategory(riskLevel, new Set(['low', 'medium', 'high', 'critical']), 'low'),
      String(memdaRequestId || ''), String(memdaSessionId || ''),
      Number(permissionSchemaVersion) >= 2 ? 2 : 1, String(permissionContextId || ''),
      String(turnId || ''), String(providerTurnId || turnId || ''), String(runtimeTurnId || ''),
      _approvalDigest(actionHash), _approvalDigest(planHash), durableIntentHash,
      Number(intentRevision) || 0, _approvalOptionFlags(approvalOptions),
      _approvalCategory(reasonCode, new Set([
        '', 'inline_generated_source', 'permission_required', 'policy_ask', 'policy_deny', 'policy_review', 'tool_permission', 'user_review', 'clause_allow', 'read_only_allow', 'in_scope_write_allow', 'verifier_real_world_harm', 'verifier_offgoal_side_effect', 'protected_path_write', 'protected_path_verified', 'deferred_to_native_mode',
      ]), ''),
      _approvalDigest(policyRevision), String(analysisRevision || '').trim().slice(0, 80),
      Math.max(1, Number(stateRevision) || 1), String(resultReason || '').slice(0, 300),
    );
    _rememberActiveApprovalContext(result.lastInsertRowid, input);
    return result.lastInsertRowid;
  })();
}

function _permissionIntentMismatch(row, expected = {}) {
  for (const [field, column] of Object.entries(S.PERMISSION_INTENT_COLUMNS)) {
    if (field === 'turnId') {
      // The client may legitimately send the provider-generated turn id
      // (row.provider_turn_id) instead of CTM's internal turn_id — both name
      // the same live turn, so either match is accepted.
      const wanted = String(expected.turnId ?? '');
      if (wanted === String(row.turn_id ?? '') || wanted === String(row.provider_turn_id ?? '')) continue;
      return field;
    }
    const wanted = ['actionHash', 'planHash', 'intentHash'].includes(field)
      ? _approvalDigest(expected[field])
      : String(expected[field] ?? '');
    if (String(row[column] ?? '') !== wanted) return field;
  }
  return '';
}

function claimMemdaPermissionResolution({ requestId, ctmViewSessionId = '', expected, expectedStateRevision = 0, resolutionId, decision, mode }) {
  const db = writeLock.getDomainDb('telemetry');
  return db.transaction(() => {
    const durableRow = db.prepare('SELECT * FROM approval_decisions WHERE memda_request_id = ? ORDER BY id DESC LIMIT 1').get(String(requestId || ''));
    const row = _approvalRowWithActiveContext(durableRow);
    if (!row) return { ok: false, code: 'permission_not_found' };
    if (Number(row.permission_schema_version) < 2) return { ok: false, code: 'permission_schema_legacy', row };
    if (ctmViewSessionId && row.session_id !== String(ctmViewSessionId)) {
      return { ok: false, code: 'permission_session_mismatch', field: 'ctmViewSessionId', row };
    }
    const suppliedExpected = expected && Object.keys(expected).length
      ? S.normalizeExpectedIntent(expected)
      : S.buildExpectedIntentFromRow(row);
    const mismatch = _permissionIntentMismatch(row, suppliedExpected);
    if (mismatch) return { ok: false, code: 'permission_intent_mismatch', field: mismatch, row };
    const rid = String(resolutionId || '');
    const wantedDecision = String(decision || '');
    const wantedMode = String(mode || '');
    const wantedAction = wantedDecision === 'deny' ? 'deny'
      : (wantedMode === 'always_user' ? 'allow_always_user'
        : (wantedMode === 'always_project' ? 'allow_always_project' : 'allow_once'));
    if (!_approvalActionAllowed(row.approval_option_flags, wantedAction)) {
      return { ok: false, code: 'permission_action_not_allowed', row };
    }
    if (!rid) return { ok: false, code: 'permission_resolution_id_required', row };
    if (row.resolution_id) {
      const exact = row.resolution_id === rid && row.resolution_decision === wantedDecision && row.resolution_mode === wantedMode;
      if (row.resolution_id === rid && !exact) return { ok: false, code: 'idempotency_conflict', row };
      return exact
        ? { ok: true, code: row.forward_state === 'terminal' ? 'permission_duplicate' : 'permission_forwarding', row }
        : { ok: false, code: 'permission_already_resolved', row };
    }
    if (expectedStateRevision && Number(row.state_revision) !== Number(expectedStateRevision)) {
      return { ok: false, code: 'permission_state_revision_mismatch', field: 'expectedStateRevision', row };
    }
    const changed = db.prepare(`UPDATE approval_decisions
      SET resolution_id = ?, resolution_decision = ?, resolution_mode = ?, forward_state = 'forwarding',
          forward_updated_at = datetime('now'), state_revision = state_revision + 1
      WHERE id = ? AND decision = 'escalated' AND resolution_id = ''`).run(rid, wantedDecision, wantedMode, row.id);
    if (changed.changes !== 1) return { ok: false, code: 'permission_claim_lost', row };
    return { ok: true, code: 'permission_claimed', row: { ...row, resolution_id: rid, resolution_decision: wantedDecision, resolution_mode: wantedMode, forward_state: 'forwarding', state_revision: Number(row.state_revision) + 1 } };
  })();
}

function commitMemdaPermissionResolution({ requestId, resolutionId, terminalDecision, outcome = {} }) {
  const db = writeLock.getDomainDb('telemetry');
  const resultFlags = (outcome?.resumed ? _APPROVAL_RESULT_RESUMED : 0)
    | (outcome?.orphaned ? _APPROVAL_RESULT_ORPHANED : 0)
    | (outcome?.persistRefused ? _APPROVAL_RESULT_PERSIST_REFUSED : 0);
  const changed = db.prepare(`UPDATE approval_decisions
    SET decision = ?, decided_by = 'user', forward_state = 'terminal', forward_updated_at = datetime('now'),
        result_status = ?, result_code = ?, result_flags = ?, result_reason = ?,
        state_revision = state_revision + 1
    WHERE memda_request_id = ? AND resolution_id = ? AND forward_state = 'forwarding'`)
    .run(
      _approvalCategory(terminalDecision, new Set(['approved', 'denied', 'expired']), 'expired'),
      Math.max(0, Math.min(999, Number(outcome?.status) || 0)),
      _approvalCategory(outcome?.code, new Set([
        'permission_duplicate', 'permission_expired', 'permission_resolved', 'permission_turn_ended',
      ]), 'permission_resolved'),
      resultFlags,
      _approvalCategory(outcome?.persistReason || outcome?.reason, new Set([
        '', 'persist_ban', 'policy', 'turn_cancelled', 'turn_ended',
      ]), ''),
      String(requestId || ''), String(resolutionId || ''),
    );
  if (changed.changes === 1) {
    _forgetActiveApprovalContext(requestId);
    return { ok: true, code: 'permission_committed' };
  }
  const row = db.prepare('SELECT * FROM approval_decisions WHERE memda_request_id = ? ORDER BY id DESC LIMIT 1').get(String(requestId || ''));
  const duplicate = row && row.resolution_id === String(resolutionId || '')
    && row.forward_state === 'terminal' && row.decision === String(terminalDecision || '');
  if (duplicate) _forgetActiveApprovalContext(requestId);
  return duplicate ? { ok: true, code: 'permission_duplicate', row } : { ok: false, code: 'permission_commit_mismatch', row };
}

function expireOpenMemdaPermissions({ sessionId = '', turnId = '', requestId = '', terminalReason = 'turn_ended' } = {}) {
  const sid = String(sessionId || '');
  const tid = String(turnId || '');
  const rid = String(requestId || '');
  if (!sid && !rid) return { ok: false, code: 'permission_expire_identity_required', changes: 0 };
  const filters = ["decision = 'escalated'", "memda_request_id != ''"];
  const params = [];
  if (rid) { filters.push('memda_request_id = ?'); params.push(rid); }
  if (sid) { filters.push('session_id = ?'); params.push(sid); }
  if (tid) { filters.push('turn_id = ?'); params.push(tid); }
  const whereClause = filters.join(' AND ');
  const db = writeLock.getDomainDb('telemetry');
  // Deliberately SELECT-then-UPDATE inside one transaction rather than
  // `UPDATE … RETURNING *`. packages/shared/sqlite-write-lock.js:672 wraps ONLY
  // `stmt.run` with the cross-process write lock + `[main-write]` telemetry
  // (`isLikelyWriteSql(sql) && typeof stmt.run === 'function'`) — a RETURNING
  // UPDATE run via `.all()` (the only way better-sqlite3 surfaces RETURNING
  // rows) never calls `.run()` at all, so it would silently skip the write
  // lock, skip the `[main-write]` inventory line, and be invisible to
  // CTM_ASSERT_NO_MAIN_WRITES. The transaction gives the same no-race
  // guarantee RETURNING would have (the SELECT and UPDATE see the same
  // snapshot), while keeping the actual write on the instrumented `.run()`
  // path. Do not "simplify" this back to RETURNING.
  const result = db.transaction(() => {
    const matched = db.prepare(`SELECT * FROM approval_decisions WHERE ${whereClause}`).all(...params);
    if (!matched.length) return { changes: 0, rows: [] };
    const info = db.prepare(`UPDATE approval_decisions
      SET decision = 'expired', decided_by = 'system', forward_state = 'terminal', forward_updated_at = datetime('now'),
          result_status = 410, result_code = 'permission_turn_ended', result_flags = ?, result_reason = ?,
          state_revision = state_revision + 1
      WHERE ${whereClause}`).run(
        _APPROVAL_RESULT_ORPHANED,
        _approvalCategory(terminalReason, new Set(['orphan_reconciled', 'turn_cancelled', 'turn_ended']), 'turn_ended'),
        ...params,
      );
    return { changes: info.changes, rows: matched };
  })();
  for (const row of result.rows) _forgetActiveApprovalContext(row.id);
  const rows = result.rows.map(row => ({ id: row.id, session_id: row.session_id, turn_id: row.turn_id, memda_request_id: row.memda_request_id }))
    .sort((a, b) => Number(a.id) - Number(b.id));
  return { ok: true, code: 'permission_expired', changes: result.changes, rows };
}

function listForwardingMemdaPermissionResolutions({ limit = 100 } = {}) {
  return S.queryForwardingMemdaPermissionResolutions(writeLock.getDomainDb('telemetry'), { limit })
    .map(_approvalRowWithActiveContext)
    .filter((row) => Boolean(row.tool_call_id));
}

// how many times has this exact prompt (session, fingerprint) been
// auto-answered 'approved' inside the trailing window? Backs the durable-answer
// repeat/escalation policy in approval-agent.js. Reuses the existing
// approval_decisions ledger (permission_context_id carries the provider's
// promptId for the codex-Network durable lane, set only there — see
// handleApprovalCheck) — no new table. `fingerprint` and `sessionId` are
// required; an empty fingerprint deliberately returns zero (never matches the
// column's NOT NULL DEFAULT '' rows) rather than counting all decisions.
// generalized in place — `decisions` defaults to ['approved'] (byte-identical).
function getRepeatApprovalState(sessionId, fingerprint, { windowMs = 600000, decisions = ['approved'] } = {}) {
  const sid = String(sessionId || '');
  const fp = String(fingerprint || '');
  if (!sid || !fp) return { countWindow: 0, total: 0 };
  const decisionList = Array.isArray(decisions) && decisions.length ? decisions.map(String) : ['approved'];
  const placeholders = decisionList.map(() => '?').join(', '); const db = writeLock.getDomainDb('telemetry');
  const sinceIso = new Date(Date.now() - Math.max(0, Number(windowMs) || 0))
    .toISOString().slice(0, 19).replace('T', ' ');
  const windowRow = db.prepare(
    `SELECT COUNT(*) AS c FROM approval_decisions
     WHERE session_id = ? AND permission_context_id = ? AND decision IN (${placeholders}) AND created_at >= ?`,
  ).get(sid, fp, ...decisionList, sinceIso);
  const totalRow = db.prepare(
    `SELECT COUNT(*) AS c FROM approval_decisions
     WHERE session_id = ? AND permission_context_id = ? AND decision IN (${placeholders})`,
  ).get(sid, fp, ...decisionList);
  return { countWindow: Number(windowRow?.c || 0), total: Number(totalRow?.c || 0) };
}

function listApprovalDecisions({ limit, sessionId } = {}) {
  let sql = 'SELECT * FROM approval_decisions WHERE 1=1';
  const params = [];
  if (sessionId) { sql += ' AND session_id = ?'; params.push(sessionId); }
  sql += ' ORDER BY created_at DESC';
  if (limit) { sql += ' LIMIT ?'; params.push(limit); }
  return writeLock.getDomainDb('telemetry').prepare(sql).all(...params).map(_approvalRowWithActiveContext);
}

function getApprovalDecisionsByIds(ids) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : [])
    .map((value) => Number(value))
    .filter((value) => Number.isSafeInteger(value) && value > 0))].slice(0, 500);
  if (!cleanIds.length) return [];
  const placeholders = cleanIds.map(() => '?').join(',');
  return writeLock.getDomainDb('telemetry').prepare(
    `SELECT * FROM approval_decisions WHERE id IN (${placeholders})`,
  ).all(...cleanIds).map(_approvalRowWithActiveContext);
}

function resolveApprovalDecision(id, decision) {
  writeLock.getDomainDb('telemetry').prepare('UPDATE approval_decisions SET decision = ?, decided_by = ? WHERE id = ?')
    .run(_approvalCategory(decision, new Set(['approved', 'denied', 'dismissed', 'expired']), 'dismissed'), 'user', id);
  _forgetActiveApprovalContext(id);
}

function getPendingEscalations(sessionId) {
  let sql = "SELECT * FROM approval_decisions WHERE decision = 'escalated'";
  const params = [];
  if (sessionId) { sql += ' AND session_id = ?'; params.push(sessionId); }
  sql += ' ORDER BY created_at DESC';
  return writeLock.getDomainDb('telemetry').prepare(sql).all(...params).map(_approvalRowWithActiveContext);
}

// Bind only categorical, non-reconstructive telemetry. Tool names, commands,
// hosts, screen text, and debug output stay in the active runtime.
function _bindApprovalObservationRow({
  sessionId,
  providerId,
  source,
  rawDetected,
  gated,
  gateReason,
  parseStatus,
  policyDecision,
  decidedBy,
  keystrokeStatus,
  screenFingerprint,
} = {}) {
  const clean = (value, max = 120) => String(value || '').trim().slice(0, max);
  return [
    clean(sessionId, 200),
    clean(providerId, 80),
    clean(source, 80),
    rawDetected ? 1 : 0,
    gated ? 1 : 0,
    clean(gateReason),
    clean(parseStatus),
    clean(policyDecision),
    clean(decidedBy),
    clean(keystrokeStatus),
    clean(screenFingerprint, 200),
  ];
}

function addApprovalObservation(observation = {}) {
  // approval_observations is TELEMETRY — flip-aware handle (reached via the untagged
  // addApprovalObservation worker op → base worker, and a main-thread fallback in server.js).
  const result = writeLock.getDomainDb('telemetry').prepare(_APPROVAL_OBS_INSERT_SQL).run(..._bindApprovalObservationRow(observation));
  return result.changes ? result.lastInsertRowid : null;
}

// Coalesced sink for the approval-observation write path: insert N observations in ONE
// transaction (one write-lock acquire / one commit) with byte-identical per-row semantics to
// addApprovalObservation. The single-threaded db-owner worker was flooded by one INSERT op per
// event (~20k/day); batching collapses that to a few ops/flush-window. Falsy entries are skipped;
// returns the number of rows inserted.
function addApprovalObservationsBatch(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 0;
  const valid = entries.filter((e) => e && typeof e === 'object');
  if (valid.length === 0) return 0;
  // approval_observations is TELEMETRY — flip-aware handle (see addApprovalObservation
  // above, which this must stay byte-identical to). Was `getDb()` (base handle): correct
  // pre-flip, "no such table" once the table physically moves to telemetry.db.
  const d = writeLock.dbFor('approval_observations');
  const stmt = d.prepare(_APPROVAL_OBS_INSERT_SQL);
  const insertAll = d.transaction((rows) => {
    let inserted = 0;
    for (const obs of rows) {
      inserted += Number(stmt.run(..._bindApprovalObservationRow(obs)).changes || 0);
    }
    return inserted;
  });
  return insertAll(valid);
}
function pruneApprovalObservations({
  retentionDays = S._APPROVAL_OBS_RETENTION_DAYS,
  maxRows = S._APPROVAL_OBS_MAX_ROWS,
  batchSize = S._APPROVAL_OBS_PRUNE_BATCH,
  maxPerRun = 0,
} = {}) {
  if (!S.db) return { deleted: 0 };
  let deleted = 0;
  const startBatch = Math.max(20, Math.min(5000, Number(batchSize) || S._APPROVAL_OBS_PRUNE_BATCH));
  const MIN_BATCH = 20;
  const MAX_BATCH = 5000;
  const perRunCap = Math.max(0, Number(maxPerRun) || 0);
  // Safety backstop so a pathological loop can't spin forever.
  const maxBatches = 20000;
  // Run a bounded DELETE repeatedly, adapting the trailing LIMIT so each statement's
  // write-lock hold stays near _APPROVAL_OBS_PRUNE_TARGET_MS regardless of cold/warm pages.
  const runAdaptive = (stmt, fixedArgs) => {
    let batch = startBatch;
    for (let i = 0; i < maxBatches; i++) {
      if (perRunCap && deleted >= perRunCap) break;
      const used = perRunCap ? Math.min(batch, perRunCap - deleted) : batch;
      const t0 = Date.now();
      const res = stmt.run(...fixedArgs, used);
      const dt = Date.now() - t0;
      const changes = res.changes || 0;
      deleted += changes;
      if (!changes || changes < used) break; // fewer than requested → no rows left to prune
      if (dt > S._APPROVAL_OBS_PRUNE_TARGET_MS * 1.5 && batch > MIN_BATCH) {
        batch = Math.max(MIN_BATCH, Math.floor(batch / 2));
      } else if (dt < S._APPROVAL_OBS_PRUNE_TARGET_MS / 2 && batch < MAX_BATCH) {
        batch = Math.min(MAX_BATCH, batch * 2);
      }
    }
  };
  try {
    // ORDER MATTERS. Do the ROW CAP first, then the age prune.
    //
    // The row cap is purely id-based (PRIMARY KEY) — `ORDER BY id DESC LIMIT 1 OFFSET N`
    // to find the boundary, then `WHERE id <= boundary` batch-deletes — so it is fast on
    // a table of ANY size (no scan; PK index seeks). The age prune filters on `created_at`,
    // which has NO leading index (only (session_id,created_at) / (screen_fingerprint,
    // created_at)), so `WHERE created_at < ?` is a FULL TABLE SCAN. Running it FIRST on a
    // large backlog held the write lock ~48s on the db-owner worker (one batch's sub-select
    // scanned the whole table). By capping to maxRows first, the age prune afterwards scans
    // at most `maxRows` (~30k) rows → milliseconds. Same final state (newest maxRows AND
    // none older than retentionDays), just without the giant scan.
    // approval_observations is TELEMETRY — flip-aware handle. Was `getDb()` (base
    // handle) in all three statements below: correct pre-flip, "no such table" once
    // the table physically moves to telemetry.db.
    const cap = Math.max(1000, Number(maxRows) || S._APPROVAL_OBS_MAX_ROWS);
    const cutoff = writeLock.dbFor('approval_observations').prepare(
      'SELECT id FROM approval_observations ORDER BY id DESC LIMIT 1 OFFSET ?'
    ).get(cap);
    if (cutoff && cutoff.id) {
      const capStmt = writeLock.dbFor('approval_observations').prepare(
        `DELETE FROM approval_observations WHERE id IN (
           SELECT id FROM approval_observations WHERE id <= ? ORDER BY id LIMIT ?
         )`
      );
      runAdaptive(capStmt, [cutoff.id]);
    }

    // Age prune (now bounded: the table is ≤ maxRows after the cap above).
    const days = Math.max(1, Number(retentionDays) || S._APPROVAL_OBS_RETENTION_DAYS);
    const ageStmt = writeLock.dbFor('approval_observations').prepare(
      `DELETE FROM approval_observations WHERE id IN (
         SELECT id FROM approval_observations
          WHERE created_at < datetime('now', ?)
          ORDER BY id LIMIT ?
       )`
    );
    runAdaptive(ageStmt, [`-${days} days`]);
  } catch (e) {
    console.error('[approval-observations] prune failed:', e.message);
  }
  return { deleted, hasMore: perRunCap > 0 && deleted >= perRunCap };
}

function listApprovalObservations({ limit = 50, sessionId } = {}) {
  let sql = 'SELECT * FROM approval_observations WHERE 1=1';
  const params = [];
  if (sessionId) { sql += ' AND session_id = ?'; params.push(sessionId); }
  sql += ' ORDER BY id DESC LIMIT ?';
  params.push(Math.max(1, Math.min(500, Number(limit) || 50)));
  return writeLock.getDomainDb('telemetry').prepare(sql).all(...params);
}

function getApprovalRescuePattern(fingerprint) {
  if (!fingerprint) return null;
  return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM approval_rescue_patterns WHERE fingerprint = ?').get(fingerprint) || null;
}

function saveApprovalRescuePattern(row = {}) {
  const fingerprint = String(row.fingerprint || '').trim();
  if (!fingerprint) throw new Error('approval rescue fingerprint is required');
  const existing = getApprovalRescuePattern(fingerprint);
  const next = {
    provider_id: row.providerId ?? row.provider_id ?? existing?.provider_id ?? '',
    detection_source: row.detectionSource ?? row.detection_source ?? existing?.detection_source ?? '',
    gate_reason: row.gateReason ?? row.gate_reason ?? existing?.gate_reason ?? '',
    status: row.status ?? existing?.status ?? 'candidate',
    attempts: Number(row.attempts ?? existing?.attempts ?? 0),
    successes: Number(row.successes ?? existing?.successes ?? 0),
    failures: Number(row.failures ?? existing?.failures ?? 0),
    consecutive_failures: Number(row.consecutiveFailures ?? row.consecutive_failures ?? existing?.consecutive_failures ?? 0),
    last_decision: row.lastDecision ?? row.last_decision ?? existing?.last_decision ?? '',
    last_outcome: row.lastOutcome ?? row.last_outcome ?? existing?.last_outcome ?? '',
    last_diagnosis: row.lastDiagnosis ?? row.last_diagnosis ?? existing?.last_diagnosis ?? '',
    rule_label: row.ruleLabel ?? row.rule_label ?? existing?.rule_label ?? '',
    rule_description: row.ruleDescription ?? row.rule_description ?? existing?.rule_description ?? '',
    approval_key: row.approvalKey ?? row.approval_key ?? existing?.approval_key ?? '',
    requires_enter: Number(row.requiresEnter ?? row.requires_enter ?? existing?.requires_enter ?? 1) ? 1 : 0,
    promoted_rule_id: row.promotedRuleId ?? row.promoted_rule_id ?? existing?.promoted_rule_id ?? null,
    cooldown_until_ms: Number(row.cooldownUntilMs ?? row.cooldown_until_ms ?? existing?.cooldown_until_ms ?? 0),
    last_warning_at_ms: Number(row.lastWarningAtMs ?? row.last_warning_at_ms ?? existing?.last_warning_at_ms ?? 0),
    last_seen_at_ms: Number(row.lastSeenAtMs ?? row.last_seen_at_ms ?? existing?.last_seen_at_ms ?? Date.now()),
    last_attempt_at_ms: Number(row.lastAttemptAtMs ?? row.last_attempt_at_ms ?? existing?.last_attempt_at_ms ?? 0),
  };

  const d = writeLock.getDomainDb('telemetry');
  if (existing) {
    d.prepare(`
      UPDATE approval_rescue_patterns
      SET provider_id = ?,
          detection_source = ?,
          gate_reason = ?,
          status = ?,
          attempts = ?,
          successes = ?,
          failures = ?,
          consecutive_failures = ?,
          last_decision = ?,
          last_outcome = ?,
          last_diagnosis = ?,
          rule_label = ?,
          rule_description = ?,
          approval_key = ?,
          requires_enter = ?,
          promoted_rule_id = ?,
          cooldown_until_ms = ?,
          last_warning_at_ms = ?,
          last_seen_at_ms = ?,
          last_attempt_at_ms = ?,
          updated_at = datetime('now')
      WHERE fingerprint = ?
    `).run(
      next.provider_id,
      next.detection_source,
      next.gate_reason,
      next.status,
      next.attempts,
      next.successes,
      next.failures,
      next.consecutive_failures,
      next.last_decision,
      next.last_outcome,
      next.last_diagnosis,
      next.rule_label,
      next.rule_description,
      next.approval_key,
      next.requires_enter,
      next.promoted_rule_id,
      next.cooldown_until_ms,
      next.last_warning_at_ms,
      next.last_seen_at_ms,
      next.last_attempt_at_ms,
      fingerprint,
    );
  } else {
    d.prepare(`
      INSERT INTO approval_rescue_patterns (
        fingerprint,
        provider_id,
        detection_source,
        gate_reason,
        status,
        attempts,
        successes,
        failures,
        consecutive_failures,
        last_decision,
        last_outcome,
        last_diagnosis,
        rule_label,
        rule_description,
        approval_key,
        requires_enter,
        promoted_rule_id,
        cooldown_until_ms,
        last_warning_at_ms,
        last_seen_at_ms,
        last_attempt_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      fingerprint,
      next.provider_id,
      next.detection_source,
      next.gate_reason,
      next.status,
      next.attempts,
      next.successes,
      next.failures,
      next.consecutive_failures,
      next.last_decision,
      next.last_outcome,
      next.last_diagnosis,
      next.rule_label,
      next.rule_description,
      next.approval_key,
      next.requires_enter,
      next.promoted_rule_id,
      next.cooldown_until_ms,
      next.last_warning_at_ms,
      next.last_seen_at_ms,
      next.last_attempt_at_ms,
    );
  }

  return getApprovalRescuePattern(fingerprint);
}

function listApprovalRescuePatterns({ limit = 50, status, providerId } = {}) {
  let sql = 'SELECT * FROM approval_rescue_patterns WHERE 1=1';
  const params = [];
  if (status) { sql += ' AND status = ?'; params.push(status); }
  if (providerId) { sql += ' AND provider_id = ?'; params.push(providerId); }
  sql += ' ORDER BY updated_at DESC LIMIT ?';
  params.push(Math.max(1, Math.min(500, Number(limit) || 50)));
  return writeLock.getDomainDb('telemetry').prepare(sql).all(...params);
}

function getApprovalAiRefinementRule(fingerprint) {
  if (!fingerprint) return null;
  return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM approval_ai_refinement_rules WHERE fingerprint = ?').get(fingerprint) || null;
}

function listApprovalAiRefinementRules({ limit = 50, status, providerId } = {}) {
  let sql = 'SELECT * FROM approval_ai_refinement_rules WHERE 1=1';
  const params = [];
  if (status) { sql += ' AND status = ?'; params.push(status); }
  if (providerId) { sql += ' AND (provider_id = ? OR provider_id = ?)'; params.push(providerId, ''); }
  sql += ' ORDER BY updated_at DESC LIMIT ?';
  params.push(Math.max(1, Math.min(500, Number(limit) || 50)));
  return writeLock.getDomainDb('telemetry').prepare(sql).all(...params);
} // pid -> { at, rows }
function _invalidateActiveApprovalRulesCache() { S._activeApprovalRulesCache.clear(); }

// Retention for approval_ai_refinement_rules `failed` rows (see the constants above for why
// this is safe). Scoped strictly to status='failed' — active + candidate are never touched.
// The (status, updated_at) composite index makes every batch an index seek (no full scan),
// and the adaptive batching keeps each write-lock hold near the target so a cold backlog
// burn-down on the db-owner worker never starves it. Runs hourly off the main loop.
function pruneApprovalAiRefinementRules({ retentionDays = S._AI_REFINEMENT_FAILED_RETENTION_DAYS, maxRows = S._AI_REFINEMENT_FAILED_MAX_ROWS, batchSize = S._APPROVAL_OBS_PRUNE_BATCH, maxPerRun = S._AI_REFINEMENT_PRUNE_MAX_PER_RUN } = {}) {
  if (!S.db) return { deleted: 0 };
  if (!writeLock._tableExists('approval_ai_refinement_rules')) return { deleted: 0 };
  let deleted = 0;
  const startBatch = Math.max(20, Math.min(5000, Number(batchSize) || S._APPROVAL_OBS_PRUNE_BATCH));
  const MIN_BATCH = 20;
  const MAX_BATCH = 5000;
  const maxBatches = 20000;
  // Per-run ceiling so one tick can't monopolize the serial db-owner worker (see the constant).
  const perRunCap = Math.max(0, Number(maxPerRun) || 0); // 0 = unbounded
  const runAdaptive = (stmt, fixedArgs) => {
    let batch = startBatch;
    for (let i = 0; i < maxBatches; i++) {
      if (perRunCap && deleted >= perRunCap) break; // hit the per-run ceiling — finish next tick
      // Clamp the final batch so we land ~exactly on the cap instead of overshooting by a
      // whole (possibly grown) batch — keeps the per-run ceiling a real bound on worker time.
      const used = perRunCap ? Math.min(batch, perRunCap - deleted) : batch;
      const t0 = Date.now();
      const res = stmt.run(...fixedArgs, used);
      const dt = Date.now() - t0;
      const changes = res.changes || 0;
      deleted += changes;
      if (!changes || changes < used) break; // fewer than requested → no more matching rows
      if (dt > S._APPROVAL_OBS_PRUNE_TARGET_MS * 1.5 && batch > MIN_BATCH) {
        batch = Math.max(MIN_BATCH, Math.floor(batch / 2));
      } else if (dt < S._APPROVAL_OBS_PRUNE_TARGET_MS / 2 && batch < MAX_BATCH) {
        batch = Math.min(MAX_BATCH, batch * 2);
      }
    }
  };
  try {
    // ROW CAP first (keep the newest maxRows failed), then AGE prune — both scoped to
    // status='failed'. The cap boundary is the updated_at of the maxRows-th newest failed
    // row (index-ordered); deleting failed rows at-or-older-than it bounds the table even if
    // every failed row is recent. We delete `<=` the boundary (not `<`) so a burst of failed
    // rows sharing one updated_at second can't wedge the cap — at worst we drop a few extra
    // failed rows that tie the boundary, which is harmless since failed rows are dead weight.
    // approval_ai_refinement_rules is TELEMETRY — flip-aware handle. Was `getDb()`
    // (base handle) in all three statements below: correct pre-flip, "no such table"
    // once the table physically moves to telemetry.db.
    const cap = Math.max(200, Number(maxRows) || S._AI_REFINEMENT_FAILED_MAX_ROWS);
    const boundary = writeLock.dbFor('approval_ai_refinement_rules').prepare(
      "SELECT updated_at FROM approval_ai_refinement_rules WHERE status='failed' ORDER BY updated_at DESC, id DESC LIMIT 1 OFFSET ?"
    ).get(cap);
    if (boundary && boundary.updated_at) {
      const capStmt = writeLock.dbFor('approval_ai_refinement_rules').prepare(
        `DELETE FROM approval_ai_refinement_rules WHERE id IN (
           SELECT id FROM approval_ai_refinement_rules
            WHERE status = 'failed' AND updated_at <= ?
            LIMIT ?
         )`
      );
      runAdaptive(capStmt, [boundary.updated_at]);
    }

    // Age prune: failed rows not updated within retentionDays.
    const days = Math.max(1, Number(retentionDays) || S._AI_REFINEMENT_FAILED_RETENTION_DAYS);
    const ageStmt = writeLock.dbFor('approval_ai_refinement_rules').prepare(
      `DELETE FROM approval_ai_refinement_rules WHERE id IN (
         SELECT id FROM approval_ai_refinement_rules
          WHERE status = 'failed' AND updated_at < datetime('now', ?)
          LIMIT ?
       )`
    );
    runAdaptive(ageStmt, [`-${days} days`]);
  } catch (e) {
    console.error('[ai-refinement-rules] prune failed:', e.message);
  }
  if (deleted > 0) _invalidateActiveApprovalRulesCache();
  return { deleted, hasMore: perRunCap > 0 && deleted >= perRunCap };
}

function saveApprovalAiRefinementRule(row = {}) {
  const fingerprint = String(row.fingerprint || '').trim();
  if (!fingerprint) throw new Error('approval AI refinement fingerprint is required');
  const existing = getApprovalAiRefinementRule(fingerprint);
  const next = {
    provider_id: row.providerId ?? row.provider_id ?? existing?.provider_id ?? '',
    miss_type: row.missType ?? row.miss_type ?? existing?.miss_type ?? '',
    source: row.source ?? existing?.source ?? '',
    status: row.status ?? existing?.status ?? 'candidate',
    detector_pattern: row.detectorPattern ?? row.detector_pattern ?? existing?.detector_pattern ?? '',
    question_pattern: row.questionPattern ?? row.question_pattern ?? existing?.question_pattern ?? '',
    yes_pattern: row.yesPattern ?? row.yes_pattern ?? existing?.yes_pattern ?? '',
    anchor_pattern: row.anchorPattern ?? row.anchor_pattern ?? existing?.anchor_pattern ?? '',
    tool_name: row.toolName ?? row.tool_name ?? existing?.tool_name ?? '',
    command_pattern: row.commandPattern ?? row.command_pattern ?? existing?.command_pattern ?? '',
    warning_pattern: row.warningPattern ?? row.warning_pattern ?? existing?.warning_pattern ?? '',
    approve_key: row.approveKey ?? row.approve_key ?? existing?.approve_key ?? '',
    confidence: Number(row.confidence ?? existing?.confidence ?? 0),
    rationale: row.rationale ?? existing?.rationale ?? '',
    sample_redacted_tail: row.sampleRedactedTail ?? row.sample_redacted_tail ?? existing?.sample_redacted_tail ?? '',
    validation_status: row.validationStatus ?? row.validation_status ?? existing?.validation_status ?? '',
    validation_message: row.validationMessage ?? row.validation_message ?? existing?.validation_message ?? '',
    telemetry_status: row.telemetryStatus ?? row.telemetry_status ?? existing?.telemetry_status ?? '',
    telemetry_error: row.telemetryError ?? row.telemetry_error ?? existing?.telemetry_error ?? '',
    last_seen_at_ms: Number(row.lastSeenAtMs ?? row.last_seen_at_ms ?? existing?.last_seen_at_ms ?? Date.now()),
  };

  const d = writeLock.getDomainDb('telemetry');
  if (existing) {
    d.prepare(`
      UPDATE approval_ai_refinement_rules
      SET provider_id = ?,
          miss_type = ?,
          source = ?,
          status = ?,
          detector_pattern = ?,
          question_pattern = ?,
          yes_pattern = ?,
          anchor_pattern = ?,
          tool_name = ?,
          command_pattern = ?,
          warning_pattern = ?,
          approve_key = ?,
          confidence = ?,
          rationale = ?,
          sample_redacted_tail = ?,
          validation_status = ?,
          validation_message = ?,
          telemetry_status = ?,
          telemetry_error = ?,
          last_seen_at_ms = ?,
          updated_at = datetime('now')
      WHERE fingerprint = ?
    `).run(
      next.provider_id,
      next.miss_type,
      next.source,
      next.status,
      next.detector_pattern,
      next.question_pattern,
      next.yes_pattern,
      next.anchor_pattern,
      next.tool_name,
      next.command_pattern,
      next.warning_pattern,
      next.approve_key,
      next.confidence,
      next.rationale,
      String(next.sample_redacted_tail || '').slice(-4000),
      next.validation_status,
      String(next.validation_message || '').slice(0, 1000),
      next.telemetry_status,
      String(next.telemetry_error || '').slice(0, 1000),
      next.last_seen_at_ms,
      fingerprint,
    );
  } else {
    d.prepare(`
      INSERT INTO approval_ai_refinement_rules (
        fingerprint,
        provider_id,
        miss_type,
        source,
        status,
        detector_pattern,
        question_pattern,
        yes_pattern,
        anchor_pattern,
        tool_name,
        command_pattern,
        warning_pattern,
        approve_key,
        confidence,
        rationale,
        sample_redacted_tail,
        validation_status,
        validation_message,
        telemetry_status,
        telemetry_error,
        last_seen_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      fingerprint,
      next.provider_id,
      next.miss_type,
      next.source,
      next.status,
      next.detector_pattern,
      next.question_pattern,
      next.yes_pattern,
      next.anchor_pattern,
      next.tool_name,
      next.command_pattern,
      next.warning_pattern,
      next.approve_key,
      next.confidence,
      next.rationale,
      String(next.sample_redacted_tail || '').slice(-4000),
      next.validation_status,
      String(next.validation_message || '').slice(0, 1000),
      next.telemetry_status,
      String(next.telemetry_error || '').slice(0, 1000),
      next.last_seen_at_ms,
    );
  }
  _invalidateActiveApprovalRulesCache();
  return getApprovalAiRefinementRule(fingerprint);
}
exports.incrementApprovalRuleMatch = incrementApprovalRuleMatch;
exports._approvalCategory = _approvalCategory;
exports._approvalOptionFlags = _approvalOptionFlags;
exports._approvalDigest = _approvalDigest;
exports._approvalActionAllowed = _approvalActionAllowed;
exports._pruneActiveApprovalContexts = _pruneActiveApprovalContexts;
exports._rememberActiveApprovalContext = _rememberActiveApprovalContext;
exports._forgetActiveApprovalContext = _forgetActiveApprovalContext;
exports._approvalRowWithActiveContext = _approvalRowWithActiveContext;
exports.overlayActiveApprovalRows = overlayActiveApprovalRows;
exports.addApprovalDecision = addApprovalDecision;
exports._permissionIntentMismatch = _permissionIntentMismatch;
exports.claimMemdaPermissionResolution = claimMemdaPermissionResolution;
exports.commitMemdaPermissionResolution = commitMemdaPermissionResolution;
exports.expireOpenMemdaPermissions = expireOpenMemdaPermissions;
exports.listForwardingMemdaPermissionResolutions = listForwardingMemdaPermissionResolutions;
exports.getRepeatApprovalState = getRepeatApprovalState;
exports.listApprovalDecisions = listApprovalDecisions;
exports.getApprovalDecisionsByIds = getApprovalDecisionsByIds;
exports.resolveApprovalDecision = resolveApprovalDecision;
exports.getPendingEscalations = getPendingEscalations;
exports._bindApprovalObservationRow = _bindApprovalObservationRow;
exports.addApprovalObservation = addApprovalObservation;
exports.addApprovalObservationsBatch = addApprovalObservationsBatch;
exports.pruneApprovalObservations = pruneApprovalObservations;
exports.listApprovalObservations = listApprovalObservations;
exports.getApprovalRescuePattern = getApprovalRescuePattern;
exports.saveApprovalRescuePattern = saveApprovalRescuePattern;
exports.listApprovalRescuePatterns = listApprovalRescuePatterns;
exports.getApprovalAiRefinementRule = getApprovalAiRefinementRule;
exports.listApprovalAiRefinementRules = listApprovalAiRefinementRules;
exports._invalidateActiveApprovalRulesCache = _invalidateActiveApprovalRulesCache;
exports.pruneApprovalAiRefinementRules = pruneApprovalAiRefinementRules;
exports.saveApprovalAiRefinementRule = saveApprovalAiRefinementRule;

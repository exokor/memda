// @a4-section server/api-prompts/part-08 -- moved verbatim from ../../api-prompts.js (V lines 7200-8160) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let _approveAllGroupRiskOverride, _approveAllGroupRuleScope, _escalationKeyFn,
  _executeAndResolveApprovalDecisionRow, _getPublishedSetting, _learnSignatureRules, _notifyMemdaParkResolution,
  _readRequestControl, approvalAgent, db, escalationReview, harvest, jsonResponse, memdaClient, permissionMatch,
  promptExecutionStatsOffThread, promptRouteError, promptStatsOffThread, readBody, routeError,
  runHarvestViaOwner, skillAutocomplete, skillAutocompleteQuery, validateLearnedPattern, validatePermRule;
srv.$mirrors({
  _approveAllGroupRiskOverride: (v) => { _approveAllGroupRiskOverride = v; },
  _approveAllGroupRuleScope: (v) => { _approveAllGroupRuleScope = v; },
  _escalationKeyFn: (v) => { _escalationKeyFn = v; },
  _executeAndResolveApprovalDecisionRow: (v) => { _executeAndResolveApprovalDecisionRow = v; },
  _getPublishedSetting: (v) => { _getPublishedSetting = v; },
  _learnSignatureRules: (v) => { _learnSignatureRules = v; },
  _notifyMemdaParkResolution: (v) => { _notifyMemdaParkResolution = v; },
  _readRequestControl: (v) => { _readRequestControl = v; }, approvalAgent: (v) => { approvalAgent = v; },
  db: (v) => { db = v; }, escalationReview: (v) => { escalationReview = v; }, harvest: (v) => { harvest = v; },
  jsonResponse: (v) => { jsonResponse = v; }, memdaClient: (v) => { memdaClient = v; },
  permissionMatch: (v) => { permissionMatch = v; },
  promptExecutionStatsOffThread: (v) => { promptExecutionStatsOffThread = v; },
  promptRouteError: (v) => { promptRouteError = v; },
  promptStatsOffThread: (v) => { promptStatsOffThread = v; }, readBody: (v) => { readBody = v; },
  routeError: (v) => { routeError = v; }, runHarvestViaOwner: (v) => { runHarvestViaOwner = v; },
  skillAutocomplete: (v) => { skillAutocomplete = v; },
  skillAutocompleteQuery: (v) => { skillAutocompleteQuery = v; },
  validateLearnedPattern: (v) => { validateLearnedPattern = v; },
  validatePermRule: (v) => { validatePermRule = v; },
});
// @a4-prelude-end

// POST /api/approval-escalations/resolve — resolve a whole TYPE at once.
// body: { action: 'whitelist'|'block'|'dismiss'|'dismiss-all', ids:[...], rule? }
// whitelist/block create an authoritative perm_rules allow/deny (honored by the
// approver + shown in the rule list); all matching escalated rows are cleared.
async function handleResolveEscalations(req, res) {
  try {
    const body = await readBody(req);
    const action = String(body.action || '').toLowerCase();
    const rule = String(body.rule || '').trim();
    if (!['whitelist', 'block', 'dismiss', 'dismiss-all', 'approve-all'].includes(action)) {
      return jsonResponse(res, 400, { error: 'invalid_action' });
    }
    // Snapshot pending rows BEFORE resolving so we can still see which carry a
    // Memda request id (resolved rows drop out of getPendingEscalations()).
    const { rows: pendingRows = [] } = await _readRequestControl('pendingEscalations');
    const _pendingRowsById = new Map(pendingRows.map((r) => [Number(r.id), r]));
    // Signatures refused by _learnSignatureRules (names no object), reported to the client.
    const rulesSkipped = [];
    // Bulk approve: whitelist EVERY pending type (one allow rule per group from its
    // suggested narrow pattern) and clear the queue. Re-group server-side so the
    // action is atomic and can't be skewed by a stale client view.
    if (action === 'approve-all') {
      const rows = pendingRows;
      const groups = escalationReview.groupEscalations(rows, _escalationKeyFn);
      let resolved = 0;
      let expired = 0;
      let failed = 0;
      let rulesCreated = 0;
      let exceptionsAdded = 0;
      let firstError = '';
      const _approveAllResolvedIds = [];
      for (const g of groups) {
        // Blocklist-escalated types can't be allow-listed (the blocklist runs first
        // and is not overridden by allow rules). Bulk-approve them EXACTLY like the
        // per-row "Exception & resolve" button: add the same NARROW "never block"
        // exception (single plain clause, verb+dir-anchored — can't match rm -rf /
        // or curl|bash) and DISMISS the rows. One click clears the whole queue; the
        // floor stays for everything it didn't explicitly except.
        if (escalationReview.isBlocklistGroup(g)) {
          let groupResolved = 0;
          for (const id of (g.ids || [])) {
            try {
              const row = _pendingRowsById.get(Number(id));
              if ((await _executeAndResolveApprovalDecisionRow(row, id, 'dismissed', 'reject')).ok) {
                resolved += 1;
                groupResolved += 1;
              }
              else throw new Error('Memda permission resolution did not commit');
            }
            catch (e) { failed += 1; if (!firstError) firstError = e.message; }
          }
          if (groupResolved > 0) {
            const exc = escalationReview.suggestException(g);
            if (exc) exceptionsAdded += await _appendBlocklistExceptions([exc], `Approved in bulk: ${g.title || 'command'}`.slice(0, 200));
          }
          continue;
        }
        const groupResolvedIds = [];
        const groupExpiredIds = [];
        for (const id of (g.ids || [])) {
          // Don't swallow resolve failures into a false "success" — count and report
          // them. An EXPIRED row (nothing left to answer) is cleared, not failed.
          try {
            const outcome = await _executeAndResolveApprovalDecisionRow(_pendingRowsById.get(Number(id)), id, 'approved', 'once');
            if (outcome.ok) {
              resolved += 1;
              groupResolvedIds.push(id);
              _approveAllResolvedIds.push(id);
            } else if (outcome.expired) {
              expired += 1;
              groupExpiredIds.push(id);
            } else throw new Error('Memda permission resolution did not commit');
          }
          catch (e) { failed += 1; if (!firstError) firstError = e.message; }
        }
        const groupClearedIds = groupResolvedIds.concat(groupExpiredIds);
        if (groupClearedIds.length > 0) {
          const clearedIdSet = new Set(groupClearedIds.map(Number));
          const groupRows = pendingRows.filter((row) => clearedIdSet.has(Number(row.id)));
          const r = String(g.suggestedRule || '').trim();
          if (/^[A-Za-z]+\([^)]*\)$/.test(r) && validatePermRule(r, { parseRule: permissionMatch.parseRule }).ok) {
            try {
              // Network groups mint a SESSION-scoped rule (keyed to the
              // escalation's own ctm_session_id) instead of today's global rule —
              // see _approveAllGroupRuleScope. Non-network groups (and the flag
              // off) are byte-identical to before.
              const ctmSessionId = (groupRows.find((row) => row.session_id) || {}).session_id || '';
              const ruleScope = _approveAllGroupRuleScope(g, ctmSessionId);
              await db.addPermRule({ rule: r, listType: 'allow', scope: ruleScope.scope, project: ruleScope.project });
              rulesCreated += 1;
            } catch (e) { /* rule may already exist — resolved rows remain terminal */ }
          }
          const { signatures } = escalationReview.clearedRowsForRule(pendingRows, groupResolvedIds, groupExpiredIds);
          rulesCreated += await _learnSignatureRules(signatures, {
            label: g.title || 'Approved in bulk',
            category: String(g.toolName || 'bash').toLowerCase().replace(/\s+/g, '-'),
            source: 'approve_all',
            skipped: rulesSkipped,
            // Network groups keep their real escalation risk ('medium')
            // instead of being minted as 'low' — see _approveAllGroupRiskOverride.
            riskLevel: _approveAllGroupRiskOverride(g),
          });
        }
      }
      // Unpark any Memda turns among the TRULY resolved rows + cascade to siblings
      // (an expired row answered nothing to unpark).
      await _notifyMemdaParkResolution(_pendingRowsById, _approveAllResolvedIds, 'once', { ruleAdded: true });
      const total = rows.length;
      return jsonResponse(res, 200, {
        ok: failed === 0,
        action, resolved, expired, failed, total, rulesCreated, rulesSkipped, exceptionsAdded, typeCount: groups.length,
        error: failed ? `Could not clear ${failed} of ${total} escalation(s): ${firstError}` : undefined,
      });
    }
    let targetIds;
    if (action === 'dismiss-all') {
      targetIds = pendingRows.map((r) => r.id);
    } else {
      targetIds = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Number.isFinite);
      if (!targetIds.length) return jsonResponse(res, 400, { error: 'ids_required' });
    }
    if ((action === 'whitelist' || action === 'block') && !/^[A-Za-z]+\([^)]*\)$/.test(rule)) {
      return jsonResponse(res, 400, { error: 'rule must look like Bash(cmd:*)' });
    }
    const resolveDecision = action === 'block' ? 'denied' : action === 'whitelist' ? 'approved' : 'dismissed';
    const memdaReply = (action === 'whitelist') ? 'once' : 'reject';
    let resolved = 0;
    let expired = 0;
    let failed = 0;
    let firstError = '';
    const _resolvedIds = [];
    const _expiredIds = [];
    for (const id of targetIds) {
      try {
        const outcome = await _executeAndResolveApprovalDecisionRow(_pendingRowsById.get(Number(id)), id, resolveDecision, memdaReply);
        // An EXPIRED row (nothing left to answer) is cleared, not failed — the rule
        // below still teaches CTM the command shape, the entire point of the click.
        if (outcome.ok) { resolved += 1; _resolvedIds.push(id); }
        else if (outcome.expired) { expired += 1; _expiredIds.push(id); }
        else throw new Error('Memda permission resolution did not commit');
      }
      catch (e) { failed += 1; if (!firstError) firstError = e.message; }
    }
    let createdRule = null;
    let rulesCreated = 0;
    // This single-group path always mints a GLOBAL rule for
    // the one named group; persistGlobal (default true) is approve-all's escape hatch
    // for its now-session-scoped network default.
    const persistGlobal = body.persistGlobal !== false;
    const { clearedIds: _clearedIds, signatures: _clearedSigs } = escalationReview.clearedRowsForRule(pendingRows, _resolvedIds, _expiredIds);
    if (_clearedIds.length > 0 && (action === 'whitelist' || action === 'block') && persistGlobal && validatePermRule(rule, { parseRule: permissionMatch.parseRule }).ok) {
      await db.addPermRule({ rule, listType: action === 'whitelist' ? 'allow' : 'deny', scope: 'global', project: '__global__' });
      createdRule = rule;
      if (action === 'whitelist') {
        rulesCreated = await _learnSignatureRules(_clearedSigs, { label: createdRule, source: 'approve_row', skipped: rulesSkipped });
      }
    }
    // Unpark any Memda coding turns among the TRULY resolved rows (an expired row
    // answered nothing); approve (whitelist) → 'once', block/dismiss → 'reject'.
    await _notifyMemdaParkResolution(_pendingRowsById, _resolvedIds, memdaReply, { ruleAdded: action === 'whitelist' && !!createdRule });
    jsonResponse(res, 200, {
      ok: failed === 0,
      action, resolved, expired, failed, total: targetIds.length, rule: createdRule, rulesCreated, rulesSkipped,
      persistGlobal,
      error: failed ? `Could not clear ${failed} of ${targetIds.length} escalation(s): ${firstError}` : undefined,
    });
  } catch (e) {
    promptRouteError(res, e, { status: 400 });
  }
}

async function handleUpsertApprovalRule(req, res) {
  try {
    const body = await readBody(req);
    // Refuse a pattern that names no object at the door (it would match every prompt).
    const verdict = validateLearnedPattern(body && body.pattern, { isSafeRegex: approvalAgent.isSafeRegex });
    if (!verdict.ok) {
      return jsonResponse(res, 400, {
        ok: false,
        code: verdict.code,
        error: `Approval rule pattern ${verdict.code}${verdict.header ? ` (matches the bare "${verdict.header}" header)` : ''}`,
      });
    }
    await db.upsertApprovalRule(body);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleToggleApprovalRule(req, res) {
  try {
    const { id, enabled } = await readBody(req);
    await db.toggleApprovalRule(id, enabled);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleDeleteApprovalRule(req, res, id) {
  await db.deleteApprovalRule(id);
  jsonResponse(res, 200, { ok: true });
}

async function handleListApprovalDecisions(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const limit = parseInt(url.searchParams.get('limit')) || 50;
  const sessionId = url.searchParams.get('sessionId') || null;
  const { rows } = await _readRequestControl('approvalDecisions', { limit, sessionId });
  jsonResponse(res, 200, { decisions: rows });
}

// Desktop Pending-tab resolve, callable without HTTP (the phone's approval.respond uses it).
async function resolveApprovalDecisionById({ id, decision, sessionId = '' }) {
  const { rows: pendingRows = [] } = await _readRequestControl('pendingEscalations');
  const row = pendingRows.find((entry) => Number(entry.id) === Number(id));
  if (!row) return { ok: false, notFound: true };
  if (!['approved', 'denied'].includes(decision)) return { ok: false, invalidDecision: true };
  return await _executeAndResolveApprovalDecisionRow(row, id, decision, decision === 'approved' ? 'once' : 'reject', sessionId);
}

async function handleResolveApprovalDecision(req, res, id) {
  try {
    const { decision, sessionId } = await readBody(req);
    const outcome = await resolveApprovalDecisionById({ id, decision, sessionId });
    if (outcome.notFound) return jsonResponse(res, 404, { ok: false, error: 'permission_not_found' });
    if (outcome.invalidDecision) return jsonResponse(res, 400, { ok: false, error: 'permission_decision_invalid' });
    if (outcome.expired) return jsonResponse(res, 409, { ok: false, error: 'approval_prompt_expired', reason: outcome.reasonCode });
    if (!outcome.ok) return jsonResponse(res, 409, { ok: false, error: 'permission_resolution_not_committed' });
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

// --- Dangerous-command blocklist (100% user-authored; default OFF) ---
// GET  /api/approval/blocklist
//   -> { enabled, custom: [{source,flags,reason,category,id}],
//        exceptions: [{source,flags,reason,id}] }
// POST /api/approval/blocklist { enabled?, customPatterns?, exceptions? }
//   -> the same shape as GET (the merged view). Any field omitted is left as-is.
//   Custom patterns and exceptions are validated server-side; an invalid one
//   returns 400 and nothing is persisted. There are no built-in patterns —
//   nothing is blocked unless the user configured it.
//
// Persistence: `approval_blocklist_enabled` (bool, default false) +
//   `approval_blocklist_config` ({ customPatterns:[{source,flags,reason,category}],
//      exceptions:[{source,flags,reason}] }). A legacy stored `disabledIds`
//   field is ignored. The agent reads both on every check (approval-agent
//   isBlocklistEnabled / getBlocklistConfig), so edits take effect without a
//   restart.
// Append NARROW "never block" exceptions to the blocklist config (validated via
// the same guard the endpoint uses, deduped by source). Shared by the Pending
// "Approve all" path (parity with the per-row "Exception & resolve" button) and
// available to any caller that needs to add an exception programmatically.
// Skips un-validatable patterns rather than throwing, so a bulk action never aborts
// on one bad signature. Returns the count actually added.
async function _appendBlocklistExceptions(sources, reasonLabel) {
  const list = Array.isArray(sources) ? sources : [];
  if (!list.length) return 0;
  const { validateUserPattern } = require('./workers/approval-blocklist');
  const cfg = _getPublishedSetting('approval_blocklist_config', null) || {};
  const exceptions = Array.isArray(cfg.exceptions) ? cfg.exceptions.slice() : [];
  const seen = new Set(exceptions.map((e) => String((e && e.source) || '')));
  let added = 0;
  for (const src of list) {
    const s = String(src || '').trim();
    if (!s || seen.has(s)) continue;
    const v = validateUserPattern({ source: s, flags: '', reason: reasonLabel || 'Approved from queue (never block)' });
    if (!v.ok) continue;
    const { category, ...rest } = v.normalized; // exceptions carry no category
    exceptions.push({ ...rest, reason: rest.reason === 'Custom blocklist pattern' ? 'Blocklist exception' : rest.reason });
    seen.add(s);
    added += 1;
  }
  if (added) { cfg.exceptions = exceptions; await db.setSetting('approval_blocklist_config', cfg); }
  return added;
}

function _blocklistView() {
  const enabled = _getPublishedSetting('approval_blocklist_enabled', false) !== false;
  const cfg = _getPublishedSetting('approval_blocklist_config', null) || {};
  const custom = Array.isArray(cfg.customPatterns)
    ? cfg.customPatterns.map((p, i) => ({
        id: (p && p.id != null) ? p.id : `c${i}`,
        source: String((p && p.source) || ''),
        flags: String((p && p.flags) || ''),
        reason: String((p && p.reason) || 'Custom blocklist pattern'),
        category: String((p && p.category) || 'custom'),
      }))
    : [];
  const exceptions = Array.isArray(cfg.exceptions)
    ? cfg.exceptions.map((p, i) => ({
        id: (p && p.id != null) ? p.id : `e${i}`,
        source: String((p && p.source) || ''),
        flags: String((p && p.flags) || ''),
        reason: String((p && p.reason) || 'Blocklist exception'),
      }))
    : [];
  return { enabled, custom, exceptions };
}
function handleGetBlocklist(_req, res) {
  try {
    jsonResponse(res, 200, _blocklistView());
  } catch (e) { promptRouteError(res, e); }
}
async function handleSetBlocklistEnabled(req, res) {
  try {
    const { validateUserPattern } = require('./workers/approval-blocklist');
    const body = await readBody(req) || {};

    if (Object.prototype.hasOwnProperty.call(body, 'enabled')) {
      await db.setSetting('approval_blocklist_enabled', !!body.enabled);
      console.log(`[approval-blocklist] enabled=${!!body.enabled}`);
    }

    const touchesConfig = Object.prototype.hasOwnProperty.call(body, 'customPatterns')
      || Object.prototype.hasOwnProperty.call(body, 'exceptions');
    if (touchesConfig) {
      const cfg = _getPublishedSetting('approval_blocklist_config', null) || {};

      if (Object.prototype.hasOwnProperty.call(body, 'customPatterns')) {
        if (!Array.isArray(body.customPatterns)) return jsonResponse(res, 400, { error: 'customPatterns must be an array' });
        if (body.customPatterns.length > 200) return jsonResponse(res, 400, { error: 'too many custom patterns (max 200)' });
        const normalized = [];
        for (let i = 0; i < body.customPatterns.length; i++) {
          const v = validateUserPattern(body.customPatterns[i]);
          if (!v.ok) return jsonResponse(res, 400, { error: `pattern ${i + 1}: ${v.error}` });
          normalized.push(v.normalized); // { source, flags, reason, category }
        }
        cfg.customPatterns = normalized;
      }

      if (Object.prototype.hasOwnProperty.call(body, 'exceptions')) {
        if (!Array.isArray(body.exceptions)) return jsonResponse(res, 400, { error: 'exceptions must be an array' });
        if (body.exceptions.length > 200) return jsonResponse(res, 400, { error: 'too many exceptions (max 200)' });
        const normalized = [];
        for (let i = 0; i < body.exceptions.length; i++) {
          const v = validateUserPattern(body.exceptions[i]);
          if (!v.ok) return jsonResponse(res, 400, { error: `exception ${i + 1}: ${v.error}` });
          const { category, ...rest } = v.normalized; // exceptions have no category
          normalized.push({ ...rest, reason: rest.reason === 'Custom blocklist pattern' ? 'Blocklist exception' : rest.reason });
        }
        cfg.exceptions = normalized;
      }

      await db.setSetting('approval_blocklist_config', cfg);
      console.log(`[approval-blocklist] config updated: ${(cfg.customPatterns || []).length} custom, ${(cfg.exceptions || []).length} exceptions`);
    }

    jsonResponse(res, 200, _blocklistView());
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

// --- Status-change hooks (idle/busy/waiting_input) ---
// GET  /api/hooks/status   -> { global: { enabled, onIdle, onBusy, onWaitingInput, timeoutMs }, envVars: {CTM_*, CCMANAGER_*} }
// PUT  /api/hooks/status   body: { enabled?, onIdle?, onBusy?, onWaitingInput?, timeoutMs? }
//
// This manages the GLOBAL config only. Per-project config lives in
// <cwd>/.ctm-hooks.json and is read directly by lib/status-hooks-config.js.
function handleGetStatusHooks(_req, res) {
  try {
    const cfg = _getPublishedSetting('ctm_status_hooks', null) || {};
    // Shape what we advertise so the UI always has the same keys.
    const normalized = {
      enabled: cfg.enabled !== false,
      onIdle: cfg.onIdle || '',
      onBusy: cfg.onBusy || '',
      onWaitingInput: cfg.onWaitingInput || '',
      timeoutMs: Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 10000,
    };
    const envVarsDocs = {
      CTM_OLD_STATE: 'previous state',
      CTM_NEW_STATE: 'new state (idle|busy|waiting_input)',
      CTM_SESSION_ID: 'CTM session id',
      CTM_PROVIDER: 'CLI provider (claude-code|codex|gemini|…)',
      CTM_WORKTREE_PATH: 'session cwd',
      CTM_WORKTREE_BRANCH: 'git branch (if in a worktree)',
      CTM_TAB_TITLE: 'tab label at transition time',
      CCMANAGER_OLD_STATE: 'alias of CTM_OLD_STATE',
      CCMANAGER_NEW_STATE: 'alias of CTM_NEW_STATE',
      CCMANAGER_SESSION_ID: 'alias of CTM_SESSION_ID',
      CCMANAGER_WORKTREE_PATH: 'alias of CTM_WORKTREE_PATH',
      CCMANAGER_WORKTREE_BRANCH: 'alias of CTM_WORKTREE_BRANCH',
    };
    jsonResponse(res, 200, {
      global: normalized,
      envVars: envVarsDocs,
      projectFile: '.ctm-hooks.json',
    });
  } catch (e) { promptRouteError(res, e); }
}
async function handlePutStatusHooks(req, res) {
  try {
    const body = await readBody(req);
    const cur = _getPublishedSetting('ctm_status_hooks', {}) || {};
    const next = { ...cur };
    if ('enabled' in body) next.enabled = !!body.enabled;
    if ('onIdle' in body) next.onIdle = typeof body.onIdle === 'string' ? body.onIdle.trim() : '';
    if ('onBusy' in body) next.onBusy = typeof body.onBusy === 'string' ? body.onBusy.trim() : '';
    if ('onWaitingInput' in body) next.onWaitingInput = typeof body.onWaitingInput === 'string' ? body.onWaitingInput.trim() : '';
    if ('timeoutMs' in body) {
      const n = Number(body.timeoutMs);
      if (Number.isFinite(n) && n > 0 && n <= 120_000) next.timeoutMs = n | 0;
    }
    await db.setSetting('ctm_status_hooks', next);
    jsonResponse(res, 200, { ok: true, global: next });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

// --- Harvest & Autocomplete & Copilot ---

async function handleHarvestPreview(req, res) {
  try {
    const result = await runHarvestViaOwner('getPromptHarvestPreview', {});
    jsonResponse(res, 200, result);
  } catch (e) { promptRouteError(res, e); }
}

async function handleRunHarvest(req, res) {
  try {
    const body = await readBody(req);
    const result = await runHarvestViaOwner('runPromptHarvest', {
      options: {
        scope: body.scope || 'incremental',
        maxDays: body.maxDays,
        projectFilter: body.projectFilter,
      },
    });
    harvest.invalidateAutocompleteCache();
    jsonResponse(res, 200, result);
  } catch (e) { promptRouteError(res, e); }
}

async function handleAutocomplete(req, res, url) {
  const q = url.searchParams.get('q') || '';
  const limit = parseInt(url.searchParams.get('limit')) || 8;
  const { rows } = await _readRequestControl('autocomplete', { query: q, limit });
  jsonResponse(res, 200, { results: rows });
}

async function handlePalette(req, res, url) {
  const q = (url.searchParams.get('q') || '').trim();
  const limit = parseInt(url.searchParams.get('limit')) || 20;

  try {
    const data = await _readRequestControl('paletteData');
    const results = [];

    // 1. Pinned prompts
    const pinned = data.pinned || [];
    for (const p of pinned) {
      results.push({ type: 'pinned', id: p.id, title: (p.title || p.content?.slice(0, 80) || 'Untitled'), icon: '\u2606' });
    }

    // 2. Recent prompt executions (user messages, deduplicated)
    const recent = data.recent || [];
    const seenRecent = new Set();
    for (const r of recent) {
      const key = r.message_text.slice(0, 100).toLowerCase();
      if (seenRecent.has(key)) continue;
      seenRecent.add(key);
      if (results.length < 25) {
        results.push({ type: 'recent', title: r.message_text.slice(0, 80), text: r.message_text, icon: '\u23F0', at: r.executed_at });
      }
    }

    // 3. Patterns
    const patterns = data.patterns || [];
    for (const p of patterns) {
      results.push({ type: 'pattern', title: (p.example_text || p.normalized_text).slice(0, 80), text: p.example_text || p.normalized_text, frequency: p.frequency, icon: '\u21BB' });
    }

    // 4. Library prompts
    const library = data.library || [];
    for (const p of library) {
      results.push({ type: 'library', id: p.id, title: (p.title || p.content?.slice(0, 80) || 'Untitled'), icon: '\u{1F4D6}' });
    }

    // 5. Built-in actions
    results.push({ type: 'action', action: 'harvest', title: 'Run Harvest', icon: '\u{1F33E}' });
    results.push({ type: 'action', action: 'detect-patterns', title: 'Auto-Tag Prompts', icon: '\u{1F3F7}' });
    results.push({ type: 'action', action: 'new-prompt', title: 'New Prompt', icon: '+' });
    results.push({ type: 'action', action: 'toggle-copilot', title: 'Toggle Copilot Panel', icon: '\u{1F916}' });

    // Filter by query if provided
    if (q) {
      const qLower = q.toLowerCase();
      const filtered = results.filter(r => {
        const title = (r.title || '').toLowerCase();
        const text = (r.text || '').toLowerCase();
        return title.includes(qLower) || text.includes(qLower);
      });
      jsonResponse(res, 200, { results: filtered.slice(0, limit) });
    } else {
      jsonResponse(res, 200, { results: results.slice(0, limit) });
    }
  } catch (e) {
    promptRouteError(res, e);
  }
}

function handleGhostComplete(req, res, url) {
  const prefix = url.searchParams.get('prefix') || '';
  const context = url.searchParams.get('context') || '';
  const result = harvest.getGhostCompletion(prefix, context);
  jsonResponse(res, 200, result || { completion: null });
}

function handleSimilarPrompts(req, res, url) {
  const text = url.searchParams.get('text') || '';
  const limit = parseInt(url.searchParams.get('limit')) || 5;
  jsonResponse(res, 200, { results: harvest.findSimilarPrompts(text, limit) });
}

async function handleListPatterns(req, res) {
  try {
    const { rows: patterns } = await _readRequestControl('patterns');
    jsonResponse(res, 200, { patterns });
  } catch (e) {
    routeError(res, 'GET /api/patterns', e, {
      status: 200,
      payload: { patterns: [], degraded: true },
    });
  }
}

function handleDetectPatterns(req, res) {
  try {
    const patterns = harvest.detectPatterns();
    jsonResponse(res, 200, { patterns, count: patterns.length });
  } catch (e) { promptRouteError(res, e); }
}

async function handleCopilotSuggest(req, res) {
  try {
    const body = await readBody(req);
    const result = await harvest.getCopilotSuggestion(body.text || '', {
      projectPath: body.projectPath,
      promptId: body.promptId,
    });
    jsonResponse(res, 200, result || { suggestion: null });
  } catch (e) { promptRouteError(res, e); }
}

async function handlePromptContext(req, res) {
  try {
    const body = await readBody(req);
    const text = body.text || '';
    if (text.length < 10) return jsonResponse(res, 200, { entities: [], knowledge: [], topics: [] });

    let entities = [];
    let knowledge = [];
    let topics = [];

    try {
      const upstream = await memdaClient.requestJson('/api/memda/context/analyze-prompt', {
        method: 'POST',
        body: { text },
      });
      entities = Array.isArray(upstream.json?.entities) ? upstream.json.entities : [];
      knowledge = Array.isArray(upstream.json?.knowledge) ? upstream.json.knowledge : [];
      topics = Array.isArray(upstream.json?.topics) ? upstream.json.topics : [];
    } catch {
      const candidateNames = new Set();
      const namePattern = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g;
      let match;
      while ((match = namePattern.exec(text)) !== null) candidateNames.add(match[1]);
      const pathPattern = /(?:\/[\w.-]+)+\.\w+/g;
      while ((match = pathPattern.exec(text)) !== null) candidateNames.add(match[0]);
      const codePattern = /\b([a-z][a-zA-Z0-9]*(?:[A-Z][a-z]+)+|[a-z]+(?:_[a-z]+){1,})\b/g;
      while ((match = codePattern.exec(text)) !== null) {
        if (match[1].length > 4) {
          let type = 'concept';
          if (match[1].startsWith('/') || /\.\w+$/.test(match[1])) type = 'file';
          else if (/[a-z][A-Z]/.test(match[1]) || match[1].includes('_')) type = 'code';
          candidateNames.add(match[1]);
          entities.push({ name: match[1], type, confidence: 0.5 });
        }
      }
      for (const name of [...candidateNames].slice(0, 15)) {
        if (!entities.some((ent) => ent.name === name)) entities.push({ name, type: 'concept', confidence: 0.5 });
      }
    }

    let effectiveness = null;
    try {
      effectiveness = harvest.getEffectivenessForPrompt(text);
    } catch {}

    jsonResponse(res, 200, { entities: entities.slice(0, 10), knowledge: knowledge.slice(0, 10), topics, effectiveness });
  } catch (e) {
    promptRouteError(res, e);
  }
}

async function handleSessionTrajectory(req, res, url) {
  const sessionId = url.searchParams.get('sessionId') || '';
  const afterIndex = parseInt(url.searchParams.get('afterIndex')) || 0;
  if (!sessionId) return jsonResponse(res, 200, { trajectory: [] });

  try {
    const { rows: nextMessages } = await _readRequestControl('sessionTrajectory', {
      sessionId,
      afterIndex,
    });

    jsonResponse(res, 200, {
      trajectory: nextMessages.map(m => ({
        text: (m.message_text || '').slice(0, 200),
        index: m.message_index,
        at: m.executed_at,
      }))
    });
  } catch (e) {
    routeError(res, 'GET /api/session-trajectory', e, {
      status: 200,
      payload: { trajectory: [], degraded: true },
    });
  }
}

async function handleCopilotChat(req, res) {
  try {
    const body = await readBody(req);
    const result = await harvest.copilotChat(body.message || '', body.history || []);
    jsonResponse(res, 200, result);
  } catch (e) { promptRouteError(res, e); }
}

function handlePromptQuality(req, res, url) {
  const text = url.searchParams.get('text') || '';
  jsonResponse(res, 200, harvest.assessPromptQuality(text));
}

// Injected by server.js: run the list query on the read-pool (off the main loop)
// and resolve to final JSON bytes, or null when the pool is unavailable. SELECT *
// with a large LIMIT blocked the loop ~3.9s; decoding its result on main also rebuilt
// a 30MB object graph, so the worker response is forwarded without parsing.
let _promptExecutionsOffThread = null;
function setPromptExecutionsOffThread(fn) { _promptExecutionsOffThread = typeof fn === 'function' ? fn : null; }

async function handleListExecutions(req, res, url) {
  const opts = {
    limit: url.searchParams.get('limit'),
    role: url.searchParams.get('role') || null,
    project: url.searchParams.get('project') || null,
    after: url.searchParams.get('after') || url.searchParams.get('since') || null,
    order: url.searchParams.get('order') || 'desc',
  };
  try {
    if (_promptExecutionsOffThread) {
      const payload = await _promptExecutionsOffThread(opts);
      if (Buffer.isBuffer(payload)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(payload);
        return;
      }
      return jsonResponse(res, 200, { executions: [], deferred: true });
    }
    return jsonResponse(res, 200, { executions: [], deferred: true });
  } catch (e) {
    routeError(res, 'GET /api/prompt-executions', e, {
      status: 200,
      payload: { executions: [], deferred: true, degraded: true },
    });
  }
}

async function handleListExecutionPairs(req, res, url) {
  const opts = {
    mode: 'pairs',
    limit: url.searchParams.get('limit'),
    after: url.searchParams.get('after') || url.searchParams.get('since') || null,
    afterSessionId: url.searchParams.get('afterSessionId') || null,
    afterMessageIndex: url.searchParams.get('afterMessageIndex'),
  };
  if (url.searchParams.get('singleTurnOnly') === '1') opts.singleTurnOnly = '1';
  try {
    const payload = _promptExecutionsOffThread
      ? await _promptExecutionsOffThread(opts)
      : null;
    if (Buffer.isBuffer(payload)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
      return;
    }
  } catch (error) {
    return routeError(res, 'GET /api/prompt-execution-pairs', error);
  }
  res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
  res.end(JSON.stringify({ deferred: true, retry: true }));
}

async function handleListExecutionSessions(req, res, url) {
  const opts = {
    mode: 'sessions',
    limit: url.searchParams.get('limit'),
    maxMessages: url.searchParams.get('maxMessages'),
    maxMessageChars: url.searchParams.get('maxMessageChars'),
    after: url.searchParams.get('after') || url.searchParams.get('since') || null,
    afterStartedAt: url.searchParams.get('afterStartedAt') || null,
    afterSessionId: url.searchParams.get('afterSessionId') || null,
  };
  try {
    const payload = _promptExecutionsOffThread
      ? await _promptExecutionsOffThread(opts)
      : null;
    if (Buffer.isBuffer(payload)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
      return;
    }
  } catch (error) {
    return routeError(res, 'GET /api/prompt-execution-sessions', error);
  }
  res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
  res.end(JSON.stringify({ deferred: true, retry: true }));
}

async function handlePromptExecutionStats(req, res) {
  try {
    if (!promptExecutionStatsOffThread) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ deferred: true, retry: true }));
      return;
    }
    const stats = await promptExecutionStatsOffThread();
    if (!stats || typeof stats !== 'object') {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ deferred: true, retry: true }));
      return;
    }
    jsonResponse(res, 200, stats);
  } catch (error) {
    routeError(res, 'GET /api/prompt-executions/stats', error);
  }
}

function handleSessionExecutions(req, res, sessionId) {
  try {
    const result = harvest.getPromptsForSession(sessionId);
    jsonResponse(res, 200, result);
  } catch (e) {
    routeError(res, 'GET /api/session/:id/executions', e, {
      status: 200,
      payload: { executions: [], sentPrompts: [], degraded: true, deferred: true },
    });
  }
}

async function handleSetOutcome(req, res, id) {
  try {
    const body = await readBody(req);
    await runHarvestViaOwner('setPromptExecutionOutcome', {
      executionId: id,
      outcome: body.outcome,
      notes: body.notes,
    });
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

function handlePromptSessions(req, res, promptId) {
  try {
    const sessions = harvest.getSessionsForPrompt(promptId);
    jsonResponse(res, 200, { sessions });
  } catch (e) {
    routeError(res, 'GET /api/prompts/:id/sessions', e, {
      status: 200,
      payload: { sessions: [], degraded: true },
    });
  }
}

function handleFrequentQuestions(req, res, url) {
  try {
    const limit = parseInt(url.searchParams.get('limit')) || 20;
    jsonResponse(res, 200, { questions: harvest.getFrequentQuestions(limit) });
  } catch (e) {
    routeError(res, 'GET /api/frequent-questions', e, {
      status: 200,
      payload: { questions: [], degraded: true },
    });
  }
}

async function handleLifecycleRefresh(req, res) {
  try {
    const result = await runHarvestViaOwner('refreshPromptLifecycle', { options: {} });
    jsonResponse(res, 200, result);
  } catch (e) { promptRouteError(res, e); }
}

async function handleUpdateEffectiveness(req, res) {
  try {
    const result = await runHarvestViaOwner('updatePromptEffectiveness', {});
    jsonResponse(res, 200, result);
  } catch (e) { promptRouteError(res, e); }
}

// --- Prompt Intelligence endpoints ---

async function handleAutoTagPrompts(req, res) {
  try {
    const result = await db.autoTagAllPrompts();
    jsonResponse(res, 200, { ok: true, ...result });
  } catch (e) { promptRouteError(res, e); }
}

async function handleDomainStats(req, res) {
  try {
    const stats = promptStatsOffThread ? await promptStatsOffThread('domain') : null;
    if (stats && typeof stats === 'object') return jsonResponse(res, 200, stats);
  } catch (error) {
    return routeError(res, 'GET /api/prompts/domain-stats', error);
  }
  res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
  res.end(JSON.stringify({ deferred: true, retry: true }));
}

async function handleHybridSearch(req, res, url) {
  try {
    const query = url.searchParams.get('q') || '';
    const limit = parseInt(url.searchParams.get('limit') || '20');
    if (!query.trim()) return jsonResponse(res, 200, { results: [] });

    // FTS5 search
    const { rows: ftsResults } = await _readRequestControl('promptFtsSearch', { query, limit });

    // Vector search (if embeddings available)
    let vecResults = [];
    try {
      const upstream = await memdaClient.requestJson(`/api/memda/prompt-embeddings/search?q=${encodeURIComponent(query)}&limit=${limit}`);
      vecResults = Array.isArray(upstream.json?.results) ? upstream.json.results : [];
    } catch { /* embeddings not available */ }

    if (vecResults.length === 0) {
      return jsonResponse(res, 200, { results: ftsResults });
    }

    // RRF fusion
    const ftsMap = new Map(ftsResults.map((r, i) => [r.id, i + 1]));
    const vecMap = new Map(vecResults.map((r, i) => [parseInt(r.entity_id), i + 1]));
    const allIds = new Set([...ftsMap.keys(), ...vecMap.keys()]);
    const k = 60;
    const scored = [];
    for (const id of allIds) {
      const ftsRank = ftsMap.get(id) || limit + 10;
      const vecRank = vecMap.get(id) || limit + 10;
      scored.push({ id, score: 1 / (k + ftsRank) + 1 / (k + vecRank) });
    }
    scored.sort((a, b) => b.score - a.score);

    // Fetch full prompt data for top results
    const missingIds = scored.slice(0, limit)
      .map((item) => item.id)
      .filter((id) => !ftsResults.some((row) => row.id === id));
    const missing = missingIds.length
      ? (await _readRequestControl('promptsByIds', { ids: missingIds })).rows
      : [];
    const results = scored.slice(0, limit).map(s => {
      const prompt = ftsResults.find(r => r.id === s.id) || missing.find((r) => r.id === s.id);
      return prompt ? { ...prompt, _searchScore: s.score } : null;
    }).filter(Boolean);

    jsonResponse(res, 200, { results });
  } catch (e) { promptRouteError(res, e); }
}

async function handleImprovePrompt(req, res) {
  try {
    const body = await readBody(req);
    const promptId = body.prompt_id || body.id;
    const prompt = promptId ? (await _readRequestControl('prompt', { id: promptId })).prompt : null;
    const promptText = body.content || (prompt ? prompt.content : '');
    const promptTitle = body.title || (prompt ? prompt.title : '');
    if (!promptText) return jsonResponse(res, 400, { error: 'No prompt content' });

    // Use copilot suggest infrastructure (context is an object)
    const result = await harvest.getCopilotSuggestion(promptText, {
      promptId,
      title: promptTitle,
    });
    jsonResponse(res, 200, result || { suggestion: null });
  } catch (e) { promptRouteError(res, e); }
}

async function handleSkillAutocomplete(req, res, url) {
  try {
    const query = url.searchParams.get('q') || '';
    const agent = normalizeSkillAutocompleteAgent(url.searchParams.get('agent') || url.searchParams.get('agentType'));
    const cwd = url.searchParams.get('cwd') || '';
    const includeSessionSeen = !agent || agent === 'all' || url.searchParams.get('includeSession') === '1';
    const { rows } = await _readRequestControl('skillAutocomplete', {
      cwd, agent, includeSessionSeen, query,
    });
    // A session that runs on a REMOTE machine has its own skill list — the hub
    // drops what that box held back and adds what only that box has. A local/absent session reads a
    // null view and the rows cross untouched.
    // The box-only names it adds go back through the SAME query match and ranking a local request
    // gets, and the same 20-row cap, so a box name never appears for a query it does not match.
    const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session') || '';
    const view = skillAutocompleteQuery.machineSkillViewFor(sessionId);
    const list = Array.isArray(rows) ? rows : [];
    jsonResponse(res, 200, view
      ? skillAutocomplete.filterAndSortSkillAutocompleteItems(
        skillAutocompleteQuery.applyMachineSkillView(list, view), query, agent || 'all',
      ).slice(0, 20)
      : list);
  } catch (e) { promptRouteError(res, e); }
}

async function handleSkillResolveIntent(req, res, url) {
  try {
    const intent = url.searchParams.get('intent') || '';
    const agent = normalizeSkillAutocompleteAgent(url.searchParams.get('agent') || url.searchParams.get('agentType'));
    const cwd = url.searchParams.get('cwd') || '';
    const { result } = await _readRequestControl('skillResolveIntent', { intent, agent, cwd });
    jsonResponse(res, result.ok === false ? 400 : 200, result);
  } catch (e) { promptRouteError(res, e, { payload: { ok: false } }); }
}

function normalizeSkillAutocompleteAgent(value) {
  return skillAutocomplete.normalizeSkillAgentType(value);
}

async function handleHarvestStats(req, res) {
  try {
    const stats = promptStatsOffThread ? await promptStatsOffThread('harvest') : null;
    if (stats && typeof stats === 'object') return jsonResponse(res, 200, stats);
  } catch (error) {
    return routeError(res, 'GET /api/harvest/stats', error);
  }
  res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
  res.end(JSON.stringify({ deferred: true, retry: true }));
}

async function handlePatternSuggestions(req, res) {
  try {
    // Find patterns used 3+ times that don't closely match an existing prompt title
    const { patterns, prompts } = await _readRequestControl('patternSuggestions');
    // Filter out system noise and patterns matching existing prompts
    const NOISE_PATTERNS = /^<(command|local-command|system|tool|user-prompt)|^\[request interrupted|^\[error|^<\/?[a-z]|^Base directory for this skill:/i;
    const suggestions = patterns.filter(p => {
      const text = (p.example_text || p.normalized_text || '').trim();
      if (text.length < 15) return false;
      // Skip system/command artifacts
      if (NOISE_PATTERNS.test(text)) return false;
      // Skip if mostly XML/HTML tags
      const tagRatio = (text.match(/<[^>]+>/g) || []).length / Math.max(text.split(/\s+/).length, 1);
      if (tagRatio > 0.3) return false;
      const textLower = text.toLowerCase().slice(0, 100);
      return !prompts.some(pr =>
        (pr.title || '').toLowerCase().includes(textLower.slice(0, 40)) ||
        (pr.content || '').toLowerCase().includes(textLower.slice(0, 40))
      );
    }).slice(0, 5);
    jsonResponse(res, 200, { suggestions });
  } catch (e) { promptRouteError(res, e); }
}

function safeParse(json, fallback) {
  try { return JSON.parse(json); } catch { return fallback; }
}
// @a4-epilogue-begin
srv.$provide({
  get handleResolveEscalations() { return handleResolveEscalations; },
  get handleUpsertApprovalRule() { return handleUpsertApprovalRule; },
  get handleToggleApprovalRule() { return handleToggleApprovalRule; },
  get handleDeleteApprovalRule() { return handleDeleteApprovalRule; },
  get handleListApprovalDecisions() { return handleListApprovalDecisions; },
  get resolveApprovalDecisionById() { return resolveApprovalDecisionById; },
  get handleResolveApprovalDecision() { return handleResolveApprovalDecision; },
  get _appendBlocklistExceptions() { return _appendBlocklistExceptions; },
  get handleGetBlocklist() { return handleGetBlocklist; },
  get handleSetBlocklistEnabled() { return handleSetBlocklistEnabled; },
  get handleGetStatusHooks() { return handleGetStatusHooks; },
  get handlePutStatusHooks() { return handlePutStatusHooks; },
  get handleHarvestPreview() { return handleHarvestPreview; },
  get handleRunHarvest() { return handleRunHarvest; }, get handleAutocomplete() { return handleAutocomplete; },
  get handlePalette() { return handlePalette; }, get handleGhostComplete() { return handleGhostComplete; },
  get handleSimilarPrompts() { return handleSimilarPrompts; },
  get handleListPatterns() { return handleListPatterns; },
  get handleDetectPatterns() { return handleDetectPatterns; },
  get handleCopilotSuggest() { return handleCopilotSuggest; },
  get handlePromptContext() { return handlePromptContext; },
  get handleSessionTrajectory() { return handleSessionTrajectory; },
  get handleCopilotChat() { return handleCopilotChat; },
  get handlePromptQuality() { return handlePromptQuality; },
  get setPromptExecutionsOffThread() { return setPromptExecutionsOffThread; },
  get handleListExecutions() { return handleListExecutions; },
  get handleListExecutionPairs() { return handleListExecutionPairs; },
  get handleListExecutionSessions() { return handleListExecutionSessions; },
  get handlePromptExecutionStats() { return handlePromptExecutionStats; },
  get handleSessionExecutions() { return handleSessionExecutions; },
  get handleSetOutcome() { return handleSetOutcome; },
  get handlePromptSessions() { return handlePromptSessions; },
  get handleFrequentQuestions() { return handleFrequentQuestions; },
  get handleLifecycleRefresh() { return handleLifecycleRefresh; },
  get handleUpdateEffectiveness() { return handleUpdateEffectiveness; },
  get handleAutoTagPrompts() { return handleAutoTagPrompts; },
  get handleDomainStats() { return handleDomainStats; },
  get handleHybridSearch() { return handleHybridSearch; },
  get handleImprovePrompt() { return handleImprovePrompt; },
  get handleSkillAutocomplete() { return handleSkillAutocomplete; },
  get handleSkillResolveIntent() { return handleSkillResolveIntent; },
  get handleHarvestStats() { return handleHarvestStats; },
  get handlePatternSuggestions() { return handlePatternSuggestions; },
}, 'ffffffffffffffffffffffffffffffffffffffffffff');
}; // @a4-epilogue-end

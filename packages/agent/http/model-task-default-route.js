'use strict';

// PUT /api/models/defaults: set (or clear) a task's default model. Split out
// of model-admin.js so the acknowledgement gate lands without growing
// that frozen dispatcher: setting the model_identity task default to a
// non-local model answers 409 unless the request carries `acknowledge_paid:
// true` (llm/background-model-pin.js paidRouteAckCheck).
//
// Extends the same route: the body may name a choice instead of a registry id —
// { taskType, identityId, routeMode: 'auto' } — and taskType 'chat' is a real row now. An
// 'auto' row is resolved by the ONE engine (llm/model-choice.js resolveModelChoice) under the
// purpose llm/model-choice.js purposeForDefaultTask() derives from the task name, and the
// ack gate reads the engine's chosen route with the same exempt-local-provider body. The two
// columns land in the same write through the store's own row (brain/models.js
// setTaskModelDefault) plus its choice columns.
//
// POST /api/models/choice/resolve is the same engine's HTTP face for callers that hold a
// stored choice but do not link Memda, e.g. CTM's Lead switch.
const { jsonResponse, readSmallJsonBody } = require('./model-admin-shared');
const { paidRouteAckCheck, paidRouteAckBody, paidRouteAckApplies } = require('../llm/background-model-pin');
const { ROLES, TASK_ROLE, resolveRoleModel } = require('../llm/model-roles');
const { resolveModelChoice, purposeForDefaultTask, listPurposes } = require('../llm/model-choice');
// The stored "Coding follows Chat" relation. The route is the ONE writer
// that fans a leader write out to its followers and clears the marker on an explicit pick on a
// follower — both inside the same transaction as the write itself.
const followDefaults = require('../brain/model-defaults-follow');

const STRICT_TASKS = Object.freeze(['model_identity']);
const USAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// 'chat' is a real model_defaults task now (it used to answer use_default_provider),
// so the accepted set is the role rows plus the strict tasks. Because the `judge` role was added,
// this derives from ROLES (llm/model-roles.js) instead of a hand-copied list that would silently
// drop a new role — every TASK_ROLE name is accepted by the check below either way.
const DEFAULT_TASKS = Object.freeze([...ROLES, ...STRICT_TASKS]);
// 'pinned' is today's fixed registry id (the column default); 'auto' means the engine picks
// the route each time the row is used.
const ROUTE_MODES = Object.freeze(['pinned', 'auto']);

// The ranker ctx the delegate path builds (llm/identity-rank-inputs.js) — the same
// builder, so an HTTP resolve can never rank against different inputs than a worker launch does.
function _rankCtx(brainApi) {
  try {
    return require('../llm/identity-rank-inputs').buildIdentityRankInputs(brainApi) || { identityRows: [] };
  } catch (e) {
    console.error('[model-choices] rank inputs unavailable:', e.message);
    return { identityRows: [] };
  }
}

// The two choice columns (`identity_id`, `route_mode`) are added by brain migration 114, whose DDL
// module owns them. A brain that has not walked the ladder yet reports that plainly instead of
// surfacing a raw "no such column" — the caller's write is refused, never half-applied.
function _choiceColumns(brainApi) {
  try {
    const cols = brainApi.getDb().prepare('PRAGMA table_info(model_defaults)').all().map((c) => c.name);
    return cols.includes('identity_id') && cols.includes('route_mode') ? true : cols;
  } catch (e) {
    console.error('[model-defaults] column probe failed:', e.message);
    return false;
  }
}

function _schemaMissing(res) {
  return jsonResponse(res, 500, { error: 'model_defaults_choice_schema_missing', hint: 'brain migration 114 (packages/agent/brain/model-defaults-choice-schema.js) has not run on this brain' });
}

// `follows_task` is migration 118's column (same DDL module as the pair above). Probed the
// same way, for the same reason — a legacy body on a brain that has not walked the ladder must keep
// working, so only a request that NAMES a follow is refused.
function _hasFollowColumn(brainApi) {
  try {
    return brainApi.getDb().prepare('PRAGMA table_info(model_defaults)').all().some((c) => c.name === 'follows_task');
  } catch (e) {
    console.error('[model-defaults] follow column probe failed:', e.message);
    return false;
  }
}

function _followSchemaMissing(res) {
  return jsonResponse(res, 500, { error: 'model_defaults_follow_schema_missing', hint: 'brain migration 118 (packages/agent/brain/model-defaults-choice-schema.js) has not run on this brain' });
}

// The auto row's write: identity_id + route_mode, plus the identity the legacy registry id maps to
// when the caller named one (mirrors migration 114's back-fill for the single row being written).
function _writeChoiceColumns(brainApi, taskType, identityId, routeMode, modelRegistryId) {
  const db = brainApi.getDb();
  const mapped = identityId || (modelRegistryId
    ? (db.prepare('SELECT identity_id FROM model_identity_map WHERE registry_id = ? LIMIT 1').get(modelRegistryId) || {}).identity_id || null
    : null);
  db.prepare('UPDATE model_defaults SET identity_id = ?, route_mode = ?, updated_at = datetime(\'now\') WHERE task_type = ?').run(mapped, routeMode, taskType);
}

// Mirror the pinned path ("keep the paid-route 409 ack behaviour for auto rows"): the engine's chosen
// route is what the row will actually spend on, so the ack reads the engine's answer rather than a
// client-named registry id. Applicability is the SAME rule the pinned path uses
// (llm/background-model-pin.js paidRouteAckApplies: only the model_identity task, only a real
// resolved registry row, only without acknowledge_paid:true) — this keeps the rule, it does not
// extend it to tasks that never asked for an acknowledgement.
function _autoRouteAck(brainApi, taskType, resolved, acknowledgePaid) {
  if (!resolved || !resolved.ok || !resolved.registry_id) return null;
  if (!paidRouteAckApplies({ taskType, modelRegistryId: resolved.registry_id, acknowledgePaid })) return null;
  const entry = brainApi.getModelRegistryEntry(resolved.registry_id);
  if (!entry || !entry.provider_id) return null;
  const provider = brainApi.getModelProvider(entry.provider_id);
  if (!provider) return null;
  const { countLowConfidence } = require('../brain/model-identity-store');
  return paidRouteAckBody({
    provider_id: entry.provider_id,
    model_id: resolved.model || entry.model_id,
    type: provider.type,
    base_url: provider.base_url,
    low_confidence: countLowConfidence(brainApi.getDb()),
  });
}

async function handleModelDefaultPut(req, res, brainApi) {
  if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
  try {
    const body = await readSmallJsonBody(req);
    // The delegate model is no longer a model_defaults task: it is a preference with a precedence
    // (session > per-agent default > vendor), stored in delegate_model_prefs.
    if (body.taskType === 'delegated_worker') {
      return jsonResponse(res, 400, { error: 'task_retired', message: 'delegated_worker is retired: set the delegate model with PUT /api/models/delegate-prefs (scope_key default:claude or default:codex)' });
    }
    if (!DEFAULT_TASKS.includes(body.taskType) && !Object.prototype.hasOwnProperty.call(TASK_ROLE, body.taskType)) {
      return jsonResponse(res, 400, { error: 'unknown_task' });
    }
    const routeMode = body.routeMode == null ? '' : String(body.routeMode);
    if (routeMode && !ROUTE_MODES.includes(routeMode)) return jsonResponse(res, 400, { error: 'unknown_route_mode', route_modes: ROUTE_MODES.slice() });
    const identityId = body.identityId == null ? null : String(body.identityId).trim();
    // `followsTask` is read only when the body PRESENTS it, so a body without it behaves
    // exactly as it did before ("followsTask is read only when present").
    const followsTask = body.followsTask == null || body.followsTask === '' ? null : String(body.followsTask).trim();
    if (followsTask) {
      if (!_hasFollowColumn(brainApi)) return _followSchemaMissing(res);
      const db = brainApi.getDb();
      const allowed = Object.prototype.hasOwnProperty.call(followDefaults.FOLLOWABLE, body.taskType)
        ? followDefaults.FOLLOWABLE[body.taskType] : null;
      // Only FOLLOWABLE's pair is legal. 400 names the whole relation table so a caller can
      // find the correct form without reading this file.
      if (allowed !== followsTask) {
        return jsonResponse(res, 400, { error: 'follow_not_allowed', followable: { ...followDefaults.FOLLOWABLE } });
      }
      // The marker AND the copied columns land together, or neither does.
      db.transaction(() => followDefaults.startFollowing(db, body.taskType, followsTask))();
      return jsonResponse(res, 200, { ok: true, ...((brainApi.listModelDefaults() || []).find((d) => d.task_type === body.taskType) || {}) });
    }
    // Only a request that NAMES a choice needs migration 114's columns. The legacy body
    // ({ taskType, modelRegistryId }) is not affected by that migration at all, so it must keep
    // working unchanged on a brain that has not walked the ladder yet — an unconditional probe
    // turned every legacy write into a 500 there (caught by
    // tests-integration/model-providers-ca.test.js).
    const hasChoiceColumns = _choiceColumns(brainApi) === true;
    if (routeMode === 'auto' && !hasChoiceColumns) return _schemaMissing(res);

    if (routeMode === 'auto') {
      if (!identityId) return jsonResponse(res, 400, { error: 'identity_required' });
      const resolved = resolveModelChoice({ identity_id: identityId, route: 'auto' }, purposeForDefaultTask(body.taskType), _rankCtx(brainApi));
      if (!resolved.ok) return jsonResponse(res, 400, resolved);
      const ackGate = _autoRouteAck(brainApi, body.taskType, resolved, body.acknowledge_paid);
      if (ackGate) return jsonResponse(res, 409, ackGate);
    } else {
      const ackGate = paidRouteAckCheck(brainApi, { taskType: body.taskType, modelRegistryId: body.modelRegistryId, acknowledgePaid: body.acknowledge_paid });
      if (ackGate) return jsonResponse(res, 409, ackGate);
    }
    // The write, its choice columns and the follower fan-out (or a follower's marker clear)
    // land in ONE transaction, so a fan-out that throws rolls the leader write back too — never a
    // half state (covered by the transaction test).
    const db = brainApi.getDb();
    const hasFollowColumn = _hasFollowColumn(brainApi);
    const isLeader = hasFollowColumn && Object.values(followDefaults.FOLLOWABLE).includes(body.taskType);
    const isFollower = hasFollowColumn && Object.prototype.hasOwnProperty.call(followDefaults.FOLLOWABLE, body.taskType);
    let saved = null;
    let followersUpdated = [];
    db.transaction(() => {
      saved = brainApi.setTaskModelDefault({ taskType: body.taskType, modelRegistryId: routeMode === 'auto' ? null : body.modelRegistryId, strategy: body.strategy, quorumSize: body.quorumSize });
      // The choice columns only exist once migration 114 has run; on a pre-114 brain the legacy write
      // above is the whole write (and its row simply reads `route_mode='pinned'`).
      if (hasChoiceColumns) _writeChoiceColumns(brainApi, saved.task_type, identityId, routeMode === 'auto' ? 'auto' : 'pinned', body.modelRegistryId);
      // A write on a LEADER (chat) copies its three columns into every row following it, in this
      // transaction. A write on a FOLLOWER (coding) is an explicit pick or a clear, so the
      // marker goes with it — a later chat change leaves this row where the user put it.
      if (isLeader) followersUpdated = followDefaults.copyToFollowers(db, saved.task_type).updated;
      else if (isFollower) followDefaults.stopFollowing(db, saved.task_type);
    })();
    const payload = { ...saved, ...((brainApi.listModelDefaults() || []).find((d) => d.task_type === saved.task_type) || {}) };
    // A leader write reports which followers it moved. Absent on every other write, so "no
    // followers" is distinguishable from "this was not a leader write".
    if (isLeader) payload.followers_updated = followersUpdated;
    return jsonResponse(res, 200, payload);
  } catch (e) {
    return jsonResponse(res, 400, { error: e.message });
  }
}

// POST /api/models/choice/resolve: the HTTP face of the ONE engine, for callers that hold
// a stored choice but do not link Memda (CTM's Lead switch). Same auth as the rest of /api/models
// (the global loopback/runtime-bearer gate in api-memda.js — there is no route-local check to
// mirror). 400 is reserved for a malformed body or an unknown purpose; the resolver's own refusal
// union (identity_unknown / route_unavailable / pin_not_servable) is a legitimate 200 answer.
async function handleModelChoiceResolve(req, res, brainApi) {
  if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
  try {
    const body = await readSmallJsonBody(req);
    const purpose = typeof body.purpose === 'string' ? body.purpose.trim() : '';
    if (!purpose) return jsonResponse(res, 400, { error: 'purpose_required', purposes: listPurposes() });
    if (typeof body.identity_id !== 'string' || !body.identity_id.trim()) return jsonResponse(res, 400, { error: 'identity_id_required' });
    if (body.route != null && typeof body.route !== 'string') return jsonResponse(res, 400, { error: 'route_invalid' });
    const result = resolveModelChoice({ identity_id: body.identity_id.trim(), route: body.route == null ? 'auto' : body.route.trim() }, purpose, _rankCtx(brainApi));
    if (!result.ok && result.code === 'unknown_purpose') return jsonResponse(res, 400, { error: 'unknown_purpose', purposes: result.purposes });
    return jsonResponse(res, 200, result);
  } catch (e) {
    return jsonResponse(res, 400, { error: e.message });
  }
}

function _price(brainApi, resolution) {
  try {
    const facts = require('../lib/model-facts').resolveModelFacts({ modelId: resolution.model, providerId: resolution.providerId || undefined, brain: brainApi });
    if (facts.cost.input == null && facts.cost.output == null) return null;
    return { input_per_1m: facts.cost.input, output_per_1m: facts.cost.output, source: facts.source.cost };
  } catch (e) {
    console.error('[model-roles] price lookup failed:', e.message);
    return null;
  }
}

// One grouped read of the ledger by feature, folded through TASK_ROLE; a feature
// outside the map counts under background. Read-only.
function _usageByRole(brainApi, sinceIso) {
  const out = Object.fromEntries(ROLES.map((r) => [r, { requests: 0, cost_usd: 0, unpriced: 0 }]));
  try {
    const rows = brainApi.getDb().prepare(
      'SELECT feature, COUNT(*) AS n, SUM(cost_usd) AS cost, SUM(cost_usd IS NULL) AS unpriced FROM model_usage_ledger WHERE occurred_at >= ? GROUP BY feature'
    ).all(sinceIso);
    for (const r of rows) {
      const role = Object.prototype.hasOwnProperty.call(TASK_ROLE, r.feature) ? TASK_ROLE[r.feature] : 'background';
      out[role].requests += r.n || 0;
      out[role].cost_usd += r.cost || 0;
      out[role].unpriced += r.unpriced || 0;
    }
  } catch (e) {
    console.error('[model-roles] usage_7d read failed:', e.message);
  }
  return out;
}

// The two stored-choice columns migration 114 adds to `model_defaults`
// (`identity_id`, `route_mode`) ride along with every row, so a settings field can pre-select
// the stored choice instead of re-deriving it. `getModelDefault` is a `SELECT *`, so a brain
// that has not walked the ladder simply has no such keys — they are omitted, never faked, and
// this read never throws for them.
function _choiceColumnsOf(row) {
  if (!row) return {};
  const out = {};
  if (row.identity_id != null) out.identity_id = row.identity_id;
  if (row.route_mode != null) out.route_mode = row.route_mode;
  // The follow marker rides along the same way — `null` for a row that is its own choice,
  // `'chat'` for a follower, the key absent entirely on a brain that has not walked migration 118.
  if (Object.prototype.hasOwnProperty.call(row, 'follows_task')) out.follows_task = row.follows_task ?? null;
  return out;
}

// GET /api/models/roles: the three roles, what each resolves to now, the tasks
// that override it, and 7-day usage. Reads only.
function handleModelRolesGet(req, res, brainApi) {
  if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
  try {
    const until = new Date();
    const since = new Date(until.getTime() - USAGE_WINDOW_MS);
    const usage = _usageByRole(brainApi, since.toISOString());
    const readRow = typeof brainApi.getModelDefault === 'function' ? brainApi.getModelDefault.bind(brainApi) : () => null;
    const roles = ROLES.map((role) => {
      const r = resolveRoleModel(brainApi, { role });
      const row = readRow(role);
      const tasks = Object.keys(TASK_ROLE).filter((t) => TASK_ROLE[t] === role).map((task) => {
        const t = resolveRoleModel(brainApi, { role, task });
        const taskRow = readRow(task);
        return { task, override_registry_id: taskRow?.model_registry_id || null, stale: t.source !== 'task' && !!taskRow?.model_registry_id, ..._choiceColumnsOf(taskRow) };
      });
      return {
        role, model_id: r.model, registry_id: r.registryId, provider_id: r.providerId, provider_type: r.providerType,
        source: r.source, stale: r.stale, price: _price(brainApi, r), tasks, usage_7d: usage[role], ..._choiceColumnsOf(row),
      };
    });
    const strict = STRICT_TASKS.map((task) => ({ task, registry_id: readRow(task)?.model_registry_id || null, ..._choiceColumnsOf(readRow(task)) }));
    const embedding = typeof brainApi.getKv === 'function' ? brainApi.getKv('embedding:active_model') : null;
    return jsonResponse(res, 200, {
      roles, strict_tasks: strict, embeddings: { model: embedding || null },
      window: { since: since.toISOString(), until: until.toISOString() },
    });
  } catch (e) {
    return jsonResponse(res, 500, { error: e.message });
  }
}

module.exports = { handleModelDefaultPut, handleModelRolesGet, handleModelChoiceResolve };

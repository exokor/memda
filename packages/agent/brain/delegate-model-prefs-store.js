'use strict';

// Delegate model preferences -- one row per scope in delegate_model_prefs:
//   session:<ctm_session_id>  the pick made for ONE lead session
//   default:claude | default:codex | default:opencode | default:dsh  the per-lead-agent default
// The per-task-class delegate default adds the optional
// CLASS segment to both scopes -- `session:<id>:<class>` and `default:<agent>:<class>` -- where
// <class> is the 8-value task-class enum (llm/task-card.js TASK_CLASSES, the ONE list; never retyped
// here). The bare forms stay valid, so every pre-existing row keeps validating.
// Every write to the table lives here. effectiveDelegatePref() walks the
// ladder session:<class> > default:<class> > session > default > vendor and names the winning rung
// as `source` (session|default|vendor) plus, for a class-scoped winner, `task_class`.
// Migration 86 also lives here: it folds the retired model_defaults
// 'delegated_worker' row into default:claude / default:codex.
const { foldDelegateLadder } = require('../llm/delegate-vendor-default');
// The task-class enum is owned by llm/task-card.js (a dependency-free module), NOT re-declared
// here -- the same list the MCP schema (mcp-contract/init/02.js) validates `task.class` against.
const { TASK_CLASSES } = require('../llm/task-card');

const LANES = Object.freeze(['native', 'routed', 'inherit']);
// The lead agents the ladder is keyed on. dsh joins as a first-class delegating lead -- its `default:dsh` rung is exactly as
// reachable as default:opencode's.
const AGENTS = Object.freeze(['claude', 'codex', 'opencode', 'dsh']);
// A CTM session id is one bounded token: no colon, so `session:<id>[:<class>]` splits unambiguously.
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,160}$/;
const FIELD_MAX = 200;
// '' = the model's own default. native: the Agent tool / spawn_agent accept up to max; routed:
// the routed Claude worker CLI (--effort) stops at xhigh; inherit carries none.
const NATIVE_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const ROUTED_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

function prefError(field, message) {
  const err = new Error(`${field}: ${message}`);
  err.code = 'delegate_pref_invalid';
  err.field = field;
  return err;
}

/**
 * The scope-key grammar: `<prefix>:<head>` or `<prefix>:<head>:<class>`, where
 *   prefix = 'session'  head = a bounded CTM session id
 *   prefix = 'default'  head = a lead agent (AGENTS)
 *   <class> = the 8-value task-class enum (TASK_CLASSES) -- a token outside it is NOT a scope key
 *             at all (never silently reinterpreted as one), so `default:codex:bogus` is invalid.
 * The class is OPTIONAL; the bare forms are what every pre-existing row uses.
 */
function isValidScopeKey(scopeKey) {
  if (typeof scopeKey !== 'string') return false;
  // A session id carries no colon, so 2 or 3 segments is the whole grammar -- 4+ is not a scope key.
  const parts = scopeKey.split(':');
  if (parts.length !== 2 && parts.length !== 3) return false;
  const [prefix, head, klass] = parts;
  if (parts.length === 3 && !TASK_CLASSES.includes(klass)) return false;
  if (prefix === 'session') return SESSION_ID_RE.test(head);
  if (prefix === 'default') return AGENTS.includes(head);
  return false;
}

function rowToPref(row) {
  return row ? {
    scope_key: row.scope_key, lane: row.lane, model: row.model, identity_id: row.identity_id,
    route_id: row.route_id, display: row.display, effort: row.effort || '', updated_at: row.updated_at,
  } : null;
}

function getDelegatePref(db, scopeKey) {
  return rowToPref(db.prepare('SELECT * FROM delegate_model_prefs WHERE scope_key = ?').get(scopeKey));
}

function optionalString(value, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > FIELD_MAX) throw prefError(field, `must be a string of at most ${FIELD_MAX} characters`);
  return value.trim();
}

// Validates and upserts one row. native/routed need a model; inherit carries none.
// route_id/identity_id/display only mean something on the routed lane (identity/route
// are resolved from `model` at use time otherwise), so other lanes store them empty.
function putDelegatePref(db, row, { now = () => new Date().toISOString() } = {}) {
  const v = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
  if (!isValidScopeKey(v.scope_key)) {
    throw prefError('scope_key', 'must be session:<ctm_session_id>[:<class>], default:claude[:<class>], default:codex[:<class>], default:opencode[:<class>] or default:dsh[:<class>]');
  }
  if (!LANES.includes(v.lane)) throw prefError('lane', 'must be native, routed or inherit');
  const model = optionalString(v.model, 'model');
  if (v.lane === 'inherit' && model !== '') throw prefError('model', 'must be empty for lane inherit');
  if (v.lane !== 'inherit' && model === '') throw prefError('model', `is required for lane ${v.lane}`);
  const routed = v.lane === 'routed';
  const identityId = routed ? optionalString(v.identity_id, 'identity_id') : '';
  const routeId = routed ? optionalString(v.route_id, 'route_id') : '';
  const display = optionalString(v.display, 'display');
  const effort = optionalString(v.effort, 'effort');
  if (effort !== '') {
    if (v.lane === 'inherit') throw prefError('effort', 'must be empty for lane inherit');
    // A routed Codex worker has no effort control, and the default:codex scope is the one scope that
    // names its agent -- the class-scoped `default:codex:<class>` names it exactly as `default:codex`
    // does. A session scope does not, so it is accepted and the worker launch ignores it.
    if (routed && (v.scope_key === 'default:codex' || v.scope_key.startsWith('default:codex:'))) throw prefError('effort', 'must be empty for a routed Codex default');
    const allowed = routed ? ROUTED_EFFORTS : NATIVE_EFFORTS;
    if (!allowed.includes(effort)) throw prefError('effort', `must be one of ${allowed.join(', ')} for lane ${v.lane}`);
  }
  const updatedAt = now();
  db.prepare(`
    INSERT INTO delegate_model_prefs (scope_key, lane, model, identity_id, route_id, display, effort, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_key) DO UPDATE SET
      lane = excluded.lane, model = excluded.model, identity_id = excluded.identity_id,
      route_id = excluded.route_id, display = excluded.display, effort = excluded.effort, updated_at = excluded.updated_at
  `).run(v.scope_key, v.lane, model, identityId, routeId, display, effort, updatedAt);
  return getDelegatePref(db, v.scope_key);
}

function deleteDelegatePref(db, scopeKey) {
  const info = db.prepare('DELETE FROM delegate_model_prefs WHERE scope_key = ?').run(scopeKey);
  return { ok: true, deleted: info.changes ? 1 : 0 };
}

/**
 * The delegate model that applies to one lead: its class-scoped session pick, else the class-scoped
 * default for its agent, else its session pick, else the default for its agent, else the vendor
 * default. `ladder` lists every rung that EXISTS (value null when unset) so a picker can show what
 * each rung would give and which one wins.
 *
 * `taskClass` is the task class the delegate call carried (the MCP schema's 8-value enum). A
 * value outside that enum is NOT a scope key and is ignored -- the fold then reads exactly the bare
 * rungs, never a reinterpreted token. With no class row stored the result is byte-for-byte the
 * pre-change result.
 * @returns {{effective:{lane,model,route_id,identity_id,display,effort,task_class?,source}, ladder:Array}}
 */
function effectiveDelegatePref(db, { ctmSessionId, agent, taskClass } = {}) {
  // AGENTS is the one list of lead agents; an absent/unknown agent keeps the historical claude
  // fallback. Reading `default:${leadAgent}` is what makes default:opencode / default:dsh
  // reachable at all.
  const leadAgent = AGENTS.includes(agent) ? agent : 'claude';
  const sessionKey = ctmSessionId ? `session:${ctmSessionId}` : '';
  const validSessionKey = isValidScopeKey(sessionKey) ? sessionKey : '';
  const klass = TASK_CLASSES.includes(taskClass) ? taskClass : '';
  return foldDelegateLadder({
    session: validSessionKey ? getDelegatePref(db, validSessionKey) : null,
    default: getDelegatePref(db, `default:${leadAgent}`),
    // The class row is read on its OWN key: `session:<id>:<class>` is a rung even when the bare
    // `session:<id>` row was never written.
    sessionClass: klass && validSessionKey ? getDelegatePref(db, `${validSessionKey}:${klass}`) : null,
    defaultClass: klass ? getDelegatePref(db, `default:${leadAgent}:${klass}`) : null,
    taskClass: klass,
  }, leadAgent);
}

// Migration 86: fold model_defaults['delegated_worker'] (the retired global worker route)
// into default:claude / default:codex as lane 'routed', once per agent whose route can
// serve that agent -- the SAME servability rule the worker-route listing applies
// (upstreamApisForRow -> servableAgents over the provider row). A row with no usable
// registry link, or whose provider serves neither agent, migrates nothing. An existing
// default:<agent> row is never overwritten. The delegated_worker row is deleted either way,
// so the migration is idempotent and no second global default survives.
function migrateDelegatedWorkerDefault(d) {
  const old = d.prepare("SELECT model_registry_id FROM model_defaults WHERE task_type = 'delegated_worker'").get();
  if (!old) return { migrated: [] };
  const migrated = [];
  if (old.model_registry_id != null) {
    const reg = d.prepare('SELECT id, provider_id, model_id, display_name FROM model_registry WHERE id = ?').get(old.model_registry_id);
    const provider = reg ? d.prepare('SELECT * FROM model_providers WHERE id = ?').get(reg.provider_id) : null;
    if (reg && provider) {
      const { upstreamApisForRow, servableAgents } = require('../llm/worker-route');
      const agents = servableAgents(upstreamApisForRow(provider).upstream_apis);
      const identity = d.prepare('SELECT identity_id FROM model_identity_map WHERE registry_id = ?').get(reg.id);
      const insert = d.prepare(`
        INSERT OR IGNORE INTO delegate_model_prefs (scope_key, lane, model, identity_id, route_id, display, updated_at)
        VALUES (?, 'routed', ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      // `agents` comes from servableAgents(), which only ever yields claude/codex,
      // so an 'opencode' or 'dsh' member of AGENTS is always skipped and this migration's
      // behaviour is unchanged by either joining the list.
      for (const agent of AGENTS) {
        if (!agents.includes(agent)) continue;
        const info = insert.run(`default:${agent}`, reg.model_id, identity ? identity.identity_id : '', reg.provider_id, reg.display_name || reg.model_id, now);
        if (info.changes) migrated.push(`default:${agent}`);
      }
    }
  }
  d.prepare("DELETE FROM model_defaults WHERE task_type = 'delegated_worker'").run();
  return { migrated };
}

module.exports = {
  LANES, AGENTS, TASK_CLASSES, NATIVE_EFFORTS, ROUTED_EFFORTS, isValidScopeKey,
  getDelegatePref, putDelegatePref, deleteDelegatePref, effectiveDelegatePref,
  migrateDelegatedWorkerDefault,
};

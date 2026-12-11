'use strict';

// Delegate model preferences:
//   GET    /api/models/delegate-prefs?ctm_session_id=&agent=claude|codex|opencode
//            -> { effective:{lane,model,route_id,identity_id,display,effort,source}, ladder:[...] }
//   PUT    /api/models/delegate-prefs { scope_key, lane, model, identity_id, route_id, display, effort } -> { row }
//   DELETE /api/models/delegate-prefs/:scope_key -> { ok, deleted }
// All reads and writes go through brain/delegate-model-prefs-store.
const { jsonResponse, readSmallJsonBody } = require('./model-admin-shared');
const store = require('../brain/delegate-model-prefs-store');
// The GET below may carry a
// `routing_job`, and the measured rung it names is resolved with the SAME code the MCP delegate
// resolver uses (measured-rung.js#measuredRungForLaunch, and its own champion-servability check) --
// never a second copy of the incumbent-rung comparison or the `prefer` resolution.
const { measuredRungForLaunch } = require('../llm/measured-rung');
const { foldDelegateLadder } = require('../llm/delegate-vendor-default');
const { championServable } = require('../llm/worker-delegate-args');

const BASE_PATH = '/api/models/delegate-prefs';
const ITEM_RE = /^\/api\/models\/delegate-prefs\/([^/]+)$/;
const PUT_FIELDS = ['scope_key', 'lane', 'model', 'identity_id', 'route_id', 'display', 'effort'];
// The measured read fetches the same route listing the MCP resolver uses, bounded so a wedged CTM
// never holds this response open. A failure is "no rule" (the base body), never a 500.
//
// Kept BELOW CTM's own measured-read
// budget (subagent-pick.js#MEASURED_RULE_READ_TIMEOUT_MS = 4000) so this side always finishes first --
// the old 5000 ms bound could outlive CTM's read, turning a resolvable rule into a silent fall-back.
const ROUTE_LISTING_TIMEOUT_MS = 2500;

function invalid(res, message) {
  return jsonResponse(res, 400, { error: 'delegate_pref_invalid', message });
}

function decodeOnce(part) {
  try { return decodeURIComponent(part); } catch { return null; /* expected: malformed percent-encoding is a 400 */ }
}

// The route listing the measured rung resolves its `prefer` against -- the SAME listing the MCP
// resolver folds, built through the one CTM client + buildWorkerRoutesResult. Injected for tests.
async function _defaultRouteListing() {
  const { providers, registryModels } = await require('../memory/ctm-context-client')
    .listWorkerRoutes({ timeoutMs: ROUTE_LISTING_TIMEOUT_MS });
  return require('../llm/worker-routes-result').buildWorkerRoutesResult({ providers, registryModels });
}

// The ACTIVE measured rules the rung looks up, read through the server's OWN brain handle --
// exactly what mcp-server/parts/02-build-degraded.js's `_measuredRungDeps` binds for the MCP
// resolver, so the two callers cannot fold different rules. Bound lazily so a GET with no
// `routing_job` never touches the store; injected for tests.
function _defaultListActiveNotes(brainApi, opts) {
  return require('../memory/routing-rules-store').createRoutingNotes({ brain: brainApi }).listRoutingNotes(opts);
}

// The base ladder's own prefs object, read exactly the way store#effectiveDelegatePref reads it (the
// store never exposes this builder, so the handler rebuilds it from its getters) -- no class scoping,
// which this route has never carried. Used only to fold a SECOND time WITH the measured rung; the
// no-job body keeps coming from effectiveDelegatePref byte-for-byte.
function _prefsFromStore(db, { ctmSessionId, agent }) {
  const leadAgent = store.AGENTS.includes(agent) ? agent : 'claude';
  const sessionKey = ctmSessionId ? `session:${ctmSessionId}` : '';
  return {
    session: store.isValidScopeKey(sessionKey) ? store.getDelegatePref(db, sessionKey) : null,
    default: store.getDelegatePref(db, `default:${leadAgent}`),
    sessionClass: null,
    defaultClass: null,
    taskClass: '',
  };
}

/**
 * The GET body, extended with the measured rung when the request carried a `routing_job`.
 *
 * No job / a flag-off rung / an unreadable listing / no active rule -> today's body, byte-for-byte.
 * A malformed job adds ONLY `routing_job_warning` to that body. A rule that resolves but does not
 * apply (incumbent mismatch, unservable prefer) adds `skip_reason`. A rule that wins is folded
 * in, so `effective.source` is `'rule'` and `effective.rule_key` names the rule.
 * @returns {Promise<object>}
 */
async function _delegatePrefBody({ db, brainApi, ctmSessionId, agent, routingJobRaw, deps }) {
  const base = store.effectiveDelegatePref(db, { ctmSessionId, agent });
  if (routingJobRaw === null || routingJobRaw === '') return base;
  let parsed;
  try {
    parsed = JSON.parse(routingJobRaw);
  } catch {
    /* expected: unparseable JSON is a bad job -> today's body plus the warning, never a 400/500 */
    return { ...base, routing_job_warning: 'routing_job_invalid' };
  }
  const listActiveNotes = deps && typeof deps.listActiveNotes === 'function'
    ? deps.listActiveNotes
    : (opts) => _defaultListActiveNotes(brainApi, opts);
  const listRoutes = deps && typeof deps.listRoutes === 'function' ? deps.listRoutes : _defaultRouteListing;
  let listing;
  try {
    listing = await listRoutes();
  } catch {
    /* expected: an unreadable CTM route listing is "no rule" -- the caller sees today's ladder. */
    return base;
  }
  const prefs = _prefsFromStore(db, { ctmSessionId, agent });
  const rung = measuredRungForLaunch({
    routingJobRaw: parsed, prefs, agent, listing, listActiveNotes,
    servable: ({ champion }) => championServable({ champion }),
  });
  // A bad job (measuredRungForLaunch refuses to normalise it) -> today's body plus the warning.
  if (rung.warning && !rung.rule && !rung.measured) return { ...base, routing_job_warning: rung.warning };
  if (!rung.measured) {
    // A rule that resolved but did not apply: report its own reason and nothing else changes.
    return rung.rule && rung.rule.skip_reason ? { ...base, skip_reason: rung.rule.skip_reason } : base;
  }
  const folded = foldDelegateLadder(prefs, agent, { measured: rung.measured });
  return { effective: folded.effective, ladder: folded.ladder };
}

async function handleDelegatePrefAdminRoute({ req, res, p, m, url, brainApi, deps } = {}) {
  const item = ITEM_RE.exec(p || '');
  if (p !== BASE_PATH && !item) return null;
  if (item ? m !== 'DELETE' : !['GET', 'PUT'].includes(m)) return null;
  if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
  try {
    const db = brainApi.getDb();
    if (m === 'GET') {
      const agent = url && url.searchParams ? url.searchParams.get('agent') : '';
      if (!store.AGENTS.includes(agent)) return invalid(res, 'agent: must be claude, codex or opencode');
      const ctmSessionId = (url.searchParams.get('ctm_session_id') || '').trim();
      if (ctmSessionId && !store.isValidScopeKey(`session:${ctmSessionId}`)) return invalid(res, 'ctm_session_id: not a valid session id');
      const routingJobRaw = url && url.searchParams ? url.searchParams.get('routing_job') : null;
      return jsonResponse(res, 200, await _delegatePrefBody({ db, brainApi, ctmSessionId, agent, routingJobRaw, deps }));
    }
    if (m === 'DELETE') {
      const scopeKey = decodeOnce(item[1]);
      if (!store.isValidScopeKey(scopeKey)) return invalid(res, 'scope_key: must be session:<ctm_session_id>, default:claude, default:codex or default:opencode');
      return jsonResponse(res, 200, store.deleteDelegatePref(db, scopeKey));
    }
    let body;
    try {
      body = await readSmallJsonBody(req);
    } catch {
      return invalid(res, 'body: must be a JSON object');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid(res, 'body: must be a JSON object');
    const values = {};
    for (const key of PUT_FIELDS) values[key] = body[key];
    try {
      return jsonResponse(res, 200, { row: store.putDelegatePref(db, values) });
    } catch (error) {
      if (error.code === 'delegate_pref_invalid') return invalid(res, error.message);
      // A scope_key the TABLE's own CHECK refuses (a brain that has not walked migration 117 yet, or
      // a form the store accepts but the constraint does not) is a bad request, never a 500: SQLite
      // reports it as SQLITE_CONSTRAINT_CHECK.
      if (error.code === 'SQLITE_CONSTRAINT_CHECK') return invalid(res, 'scope_key: refused by the delegate_model_prefs CHECK constraint');
      throw error;
    }
  } catch (error) {
    return jsonResponse(res, 500, { error: error.message || 'delegate pref admin failed' });
  }
}

module.exports = { handleDelegatePrefAdminRoute, ROUTE_LISTING_TIMEOUT_MS };

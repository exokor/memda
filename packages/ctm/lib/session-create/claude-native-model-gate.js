'use strict';

// A Claude LEAD relaunch re-derives its launch recipe from the DURABLE record: `startup_tasks.model_id`
// plus the `session_lead_route` row (lib/session-create/provider-process.js reads both). Neither Claude
// nor Codex gets a `--model` injected by lib/create/resolve-launch-params.js, so on a relaunch the CLI
// itself resumes whatever model its own session store remembers — which is the session's LAST model.
//
// This matters when the remembered model is a route-only WIRE model (served only through a provider
// route): with no `session_lead_route` row, CTM would spawn a plain native `claude --resume`, the CLI
// would dial api.anthropic.com with that wire model, and every turn would end with the synthetic
// assistant message "There's an issue with the selected model …". The session's own durable record
// still names the route — in `session_subagent_pick_launch` (`kind='routed'`, `route_id` + `model`) —
// so this gate reads it before a native spawn.
//
// So before a NATIVE Claude spawn this gate asks: can the record's model be served natively at all?
//   * a native id (an alias or a concrete `claude-*` id) -> `{ native: true }`, byte-for-byte as before;
//   * a route-only id WITH a durable routed pick -> the route row is written from that pick (CTM's
//     own record, never a guess) and the caller runs its routed branch unchanged;
//   * a route-only id with NO recoverable route -> a deterministic refusal BEFORE any PTY exists,
//     naming the session and the model — never a CLI that answers "model may not exist".
//
// Nothing here is flag-gated and nothing here spawns a process: the pick read is one readonly SQLite
// lookup and the route write is the same store write the first launch uses (lib/program/lane-launch.js).

const { CLAUDE_ALIASES } = require('../claude-model-selection-vocabulary');

// The route/model columns `session_lead_route` accepts (lib/storage/session-lead-route-store.js).
const MAX_ROUTE_FIELD_LENGTH = 200;
// The pick-row kind that means "this launch's model comes from a route" (lib/storage/delegate-pref-
// mirror-store.js LAUNCH_KINDS).
const ROUTED_PICK_KIND = 'routed';
// The refusal code (server.js RESUME_BLOCK_MESSAGES / the client's error map render the same id).
const CLAUDE_MODEL_UNSERVABLE = 'claude_model_unservable';

/**
 * A CLI-versioned model id can carry a `[1m]`-style suffix; the CLI's own vocabulary is the bare id.
 * Pure, never throws.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeModelId(value) {
  return String(value == null ? '' : value).trim().replace(/\[[^\]]*\]$/, '').trim();
}

/**
 * can a NATIVE Claude CLI serve `model` itself? A Claude alias or a concrete `claude-*` id is
 * Anthropic's own catalog and always runs natively; every other id is a WIRE model that only a gateway
 * route can serve. An EMPTY model is native by definition — the record names no model, so the CLI's own
 * saved default decides, and that default is a native model.
 *
 * @param {{ model?: unknown }} [input]
 * @returns {{ native: boolean, model: string }}
 */
function classifyNativeClaudeModel(input = {}) {
  const model = normalizeModelId(input.model);
  if (!model) return { native: true, model: '' };
  const id = model.toLowerCase();
  return { native: CLAUDE_ALIASES.includes(id) || id.startsWith('claude-'), model };
}

/**
 * Write `session_lead_route` from the session's own durable routed subagent pick.
 *
 * The pick row is CTM's own record of the launch that chose this model, so this never guesses: no row,
 * a non-routed kind (native/inherit/none/unservable), or a blank route id means no recovery. An EXISTING `session_lead_route` row wins byte-for-byte — the read below
 * short-circuits — so two concurrent relaunches converge on one row.
 *
 * `leadModel` is the DURABLE record's model, and it gates the read: a `session_subagent_pick_launch`
 * row is the record of a launch whose model came from a route ONLY when it names that same model. A
 * NATIVE Claude lead with a routed SUBAGENT pick is the other, equally supported shape — there the pick
 * names a CHILD model and the lead's own launch stays byte-for-byte native
 *
 * Reading such a row as the LEAD's route would hijack the lead onto a child's route, so a pick that
 * names any other model is evidence of nothing and `evidence` stays false.
 *
 * @returns {Promise<{ ok: true, route: {route_id:string, model:string, context_window:null}, written:boolean }
 *                 | { ok: false, reason: string, evidence: boolean }>}
 *          `evidence` is true only when a routed pick row POSITIVELY names this lead's own model — the
 *          one state in which "no recoverable route" is a real, provable defect rather than ignorance.
 */
async function reconcileLeadRouteFromPick({ ctmSessionId, leadModel, dbModule, recordSessionDiagnostic } = {}) {
  const id = String(ctmSessionId || '').trim();
  if (!id) return { ok: false, reason: 'no_session', evidence: false };
  const wanted = normalizeModelId(leadModel);
  let existing = null;
  try {
    existing = typeof dbModule?.getSessionLeadRoute === 'function' ? (dbModule.getSessionLeadRoute(id) || null) : null;
  } catch {
    // expected: an unreadable route row reads as absent — the write below is INSERT-if-absent, so a
    // concurrent writer still wins rather than being overwritten.
    existing = null;
  }
  if (existing) {
    return { ok: true, written: false, route: {
      route_id: existing.route_id, model: existing.model,
      context_window: existing.context_window == null ? null : existing.context_window,
    } };
  }
  let pick = null;
  try {
    const mirror = dbModule && dbModule.delegatePrefMirror;
    pick = mirror && typeof mirror.getLaunch === 'function' ? (mirror.getLaunch(id) || null) : null;
  } catch {
    // expected: an unreadable pick row is "no durable pick" — never a guess .
    pick = null;
  }
  const routeId = String(pick?.route_id || '').trim();
  const model = normalizeModelId(pick?.model);
  if (!pick || String(pick.kind || '') !== ROUTED_PICK_KIND) return { ok: false, reason: 'no_pick_route', evidence: false };
  // The pick must name THIS lead's model (see the header). Anything else is a child-model preference.
  if (!wanted || model !== wanted) return { ok: false, reason: 'pick_model_mismatch', evidence: false };
  // From here the pick row IS the lead's own routed launch, so an unusable field is a proven defect.
  if (!routeId || !model || routeId.length > MAX_ROUTE_FIELD_LENGTH || model.length > MAX_ROUTE_FIELD_LENGTH) {
    return { ok: false, reason: 'no_pick_route', evidence: true };
  }
  let stored = null;
  try {
    if (typeof dbModule?.setSessionLeadRoute === 'function') {
      stored = await dbModule.setSessionLeadRoute({ ctmSessionId: id, agent: 'claude', routeId, model, display: model, contextWindow: null });
    }
  } catch {
    // REPORT via the diagnostic below: a failed route write leaves NO durable route, so the caller
    // must refuse rather than spawn a native CLI onto a route-only model.
    stored = null;
  }
  if (!stored) return { ok: false, reason: 'route_write_failed', evidence: true };
  if (typeof recordSessionDiagnostic === 'function') {
    recordSessionDiagnostic(id, 'lead-route-recovered-from-pick', { route_id: routeId, model });
  }
  return { ok: true, written: true, route: { route_id: routeId, model, context_window: null } };
}

/**
 * The refusal message. ONE sentence, naming the session's own session id and the model, and the way
 * out (the model picker relaunches the session).
 */
function claudeModelUnservableMessage({ sessionId, model } = {}) {
  const id = String(sessionId || '').trim();
  const wireModel = normalizeModelId(model);
  return `Session ${id} was launched on \`${wireModel}\`, which is served only through a model route; `
    + 'that route could not be recovered, so the session was not relaunched. Pick a model for this session to relaunch it.';
}

/**
 * The relaunch-time hook, called by provider-process.js when a Claude LEAD is about to be spawned
 * natively on the durable record (no `_launchLeadRoute` object and no `session_lead_route` row).
 * Returns `{ native: true }` when the record's model is servable natively (or when nothing proves
 * otherwise — an unresolvable record is not evidence of a defect), `{ target }` when the pick row
 * supplied the lead's own route (the caller runs its routed branch unchanged), or `{ refused: true }`
 * after the deterministic refusal was recorded and the client told .
 */
async function gateNativeClaudeLaunch({ sessionId, model, dbModule, recordSessionDiagnostic,
  markSessionResumeBlocked, ws = null, wsSend = null } = {}) {
  const classified = classifyNativeClaudeModel({ model });
  if (classified.native) return { native: true };
  const recovered = await reconcileLeadRouteFromPick({ ctmSessionId: sessionId, leadModel: classified.model,
    dbModule, recordSessionDiagnostic });
  if (recovered.ok) {
    const { route_id: routeId, model: wireModel, context_window: contextWindow } = recovered.route;
    return { target: { routeId, model: wireModel, contextWindow } };
  }
  // No proof this launch ever rode a route (no pick row, or one that names a CHILD model): leave the
  // native launch byte-for-byte as it was. Logged so the shape is visible, never blocking.
  if (!recovered.evidence) {
    if (typeof recordSessionDiagnostic === 'function') {
      recordSessionDiagnostic(sessionId, 'claude-model-unservable-unproven', { model: classified.model, reason: recovered.reason });
    }
    return { native: true };
  }
  if (typeof recordSessionDiagnostic === 'function') {
    recordSessionDiagnostic(sessionId, 'claude-model-unservable', { model: classified.model, reason: recovered.reason });
  }
  const message = claudeModelUnservableMessage({ sessionId, model: classified.model });
  if (typeof markSessionResumeBlocked === 'function') {
    markSessionResumeBlocked(sessionId, {
      code: CLAUDE_MODEL_UNSERVABLE, message, agentType: 'claude', model: classified.model, deterministic: true,
    }, 'claude-native-model-gate');
  }
  if (ws && typeof wsSend === 'function') wsSend(ws, JSON.stringify({ type: 'error', code: CLAUDE_MODEL_UNSERVABLE, message }));
  return { refused: true };
}

module.exports = {
  CLAUDE_MODEL_UNSERVABLE,
  MAX_ROUTE_FIELD_LENGTH,
  ROUTED_PICK_KIND,
  claudeModelUnservableMessage,
  classifyNativeClaudeModel,
  gateNativeClaudeLaunch,
  normalizeModelId,
  reconcileLeadRouteFromPick,
};

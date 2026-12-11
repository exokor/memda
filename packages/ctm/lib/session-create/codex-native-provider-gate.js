'use strict';

// The incident this closes: a Codex LEAD is launched natively with startup args `["resume", T]` and
// NO `session_lead_route` row. Codex 0.163's `thread/resume` injects the thread's own stored
// provider (`$CODEX_HOME/state_5.sqlite` -> threads.model_provider, e.g. `ctm-lead`) into its config
// load, which then fails "Model provider `ctm-lead` not found" -> exit 1 -> the 3-restart budget
// burns 50 s and the session ends blocked with a message that says nothing about the cause.
//
// the provider a spawned Codex process loads is CTM's decision (the route row), never the
// string in the thread.: that string is read ONLY to decide whether a NATIVE launch can
// succeed. So before a native spawn this gate asks: is the thread's stored provider one a native
// `codex` config load resolves (its built-ins ∪ the user `[model_providers]` table)? If not, the
// launch is either repaired from CTM's own transition journal
// or refused deterministically before any PTY exists — never spawned to die.
//
// Nothing here is flag-gated, and nothing here spawns a process: reading the state row is a single
// readonly SQLite lookup and the rollout fallback only reads the file's first line.

const path = require('node:path');
const { getCodexStateThreadById, readCodexRolloutMetadata } = require('../session-history');
const codexConfigGuard = require('../codex-config-guard');

// codex-rs/core/src/config/mod.rs built_in_model_providers(); `openai` is the default when unset.
const NATIVE_BUILTIN_PROVIDERS = Object.freeze(['openai', 'ollama', 'lmstudio', 'amazon-bedrock']);

// The route/model columns `session_lead_route` accepts (lib/storage/session-lead-route-store.js).
const MAX_ROUTE_FIELD_LENGTH = 200;

/**
 * Read the provider a native `codex resume <threadId>` would load for this thread.
 *
 * Order is the authority order Codex itself uses: the state DB row wins — it
 * is what `thread/resume` reads — then the rollout's own `session_meta.model_provider`, then the
 * built-in default. `codexHome` is the CODEX_HOME directory the launch uses; the state DB lookup
 * takes the HOME it derives `<HOME>.codex` from, so `homeDir` may be passed explicitly and is
 * otherwise taken to be `codexHome` parent.
 *
 * @returns {{ provider: string, source: 'state_db'|'rollout'|'default', rolloutPath: string|null }}
 */
function readCodexThreadProvider({ threadId, codexHome = null, homeDir, rolloutPath = null,
  getStateThread = getCodexStateThreadById, readRolloutMeta = readCodexRolloutMetadata } = {}) {
  const id = String(threadId || '').trim();
  const fallbackPath = rolloutPath ? String(rolloutPath) : null;
  if (!id) return { provider: 'openai', source: 'default', rolloutPath: fallbackPath };
  const resolvedHome = homeDir !== undefined && homeDir !== null
    ? homeDir
    : (codexHome ? path.dirname(String(codexHome)) : undefined);
  let row = null;
  try {
    row = getStateThread(id, resolvedHome) || null;
  } catch {
    row = null; /* expected: a corrupt/unreadable state DB degrades to the rollout fallback*/
  }
  const stateProvider = String(row?.model_provider || '').trim();
  const stateRolloutPath = String(row?.rollout_path || '').trim();
  if (stateProvider) {
    return { provider: stateProvider, source: 'state_db', rolloutPath: stateRolloutPath || fallbackPath };
  }
  const file = stateRolloutPath || fallbackPath;
  if (file) {
    let meta = null;
    try {
      meta = readRolloutMeta(file) || null;
    } catch {
      meta = null; /* expected: a missing/malformed rollout is not a provider source*/
    }
    const rolloutProvider = String(meta?.model_provider || '').trim();
    if (rolloutProvider) return { provider: rolloutProvider, source: 'rollout', rolloutPath: file };
  }
  return { provider: 'openai', source: 'default', rolloutPath: file || null };
}

/**
 * Decide whether a NATIVE spawn can serve this thread.
 * native === true iff provider ∈ NATIVE_BUILTIN_PROVIDERS ∪ keys(config.toml[model_providers]).
 *
 * @returns {{ native: boolean, provider: string, source: string, configProviders: string[] }}
 */
function classifyCodexThreadProvider({ provider, source = '', codexHome = null,
  readConfigToml = codexConfigGuard.readModelProviderKeys } = {}) {
  const id = String(provider || '').trim();
  let configProviders = [];
  try {
    const listed = readConfigToml(codexHome);
    if (Array.isArray(listed)) configProviders = listed.map((key) => String(key));
  } catch {
    configProviders = []; /* expected: an unreadable config.toml declares no user providers*/
  }
  const native = !!id && (NATIVE_BUILTIN_PROVIDERS.includes(id) || configProviders.includes(id));
  return { native, provider: id, source, configProviders };
}

/**
 * Find the newest `coding_model_transitions` row for `ctmSessionId` whose parsed target recipe
 * names this thread on the Codex harness with a route, and write `session_lead_route` from it.
 *
 * The journal is CTM's own record of the fork it launched, so this never guesses: no matching row
 * means no repair (`{ ok: false, reason: 'no_journal_route' }`) and refuses the launch. An
 * EXISTING route row wins byte-for-byte: the read below short-circuits, and the store's write is
 * INSERT … ON CONFLICT DO NOTHING through the DB-owner mutation lane (awaited), so two concurrent
 * cold restores converge on one row.
 *
 * @returns {{ ok: true, route: { route_id: string, model: string, context_window: null, transition_id: string }, written: boolean }
 *        | { ok: false, reason: 'no_journal_route' }}
 */
async function reconcileLeadRouteFromJournal({ ctmSessionId, threadId, dbModule, recordSessionDiagnostic } = {}) {
  const id = String(ctmSessionId || '').trim();
  const thread = String(threadId || '').trim();
  if (!id || !thread) return { ok: false, reason: 'no_journal_route' };
  let rows = [];
  try {
    rows = typeof dbModule?.getCodingModelTransitionsForThread === 'function'
      ? (dbModule.getCodingModelTransitionsForThread(id, thread) || [])
      : [];
  } catch {
    rows = []; /* expected: an unreadable journal is not a route source — refuse, never guess*/
  }
  const row = rows.find((candidate) => {
    const recipe = candidate?.target_recipe || {};
    return String(recipe.providerThreadId || '') === thread
      && String(recipe.harness || '') === 'codex-cli'
      && String(recipe.routeId || '').trim().length > 0;
  }) || null;
  if (!row) return { ok: false, reason: 'no_journal_route' };
  const routeId = String(row.target_recipe.routeId || '').trim();
  const model = String(row.target_recipe.wireModelId || '').trim();
  const transitionId = String(row.transition_id || '').trim();
  if (!routeId || !model || !transitionId
      || routeId.length > MAX_ROUTE_FIELD_LENGTH || model.length > MAX_ROUTE_FIELD_LENGTH) {
    return { ok: false, reason: 'no_journal_route' };
  }
  let existing = null;
  try {
    existing = typeof dbModule?.getSessionLeadRoute === 'function' ? dbModule.getSessionLeadRoute(id) : null;
  } catch {
    existing = null; /* expected: an unreadable route row is treated as absent — the store's write is idempotent */
  }
  let written = false;
  let route;
  if (existing) {
    route = {
      route_id: existing.route_id, model: existing.model,
      context_window: existing.context_window == null ? null : existing.context_window,
      transition_id: existing.transition_id || null,
    };
  } else {
    let stored = null;
    if (typeof dbModule?.setSessionLeadRoute === 'function') {
      stored = await dbModule.setSessionLeadRoute({
        ctmSessionId: id, agent: 'codex', routeId, model, display: model,
        contextWindow: null, transitionId,
      });
    }
    written = !!stored;
    route = { route_id: routeId, model, context_window: null, transition_id: transitionId };
  }
  if (typeof recordSessionDiagnostic === 'function') {
    recordSessionDiagnostic(id, 'lead-route-reconciled-from-journal', {
      transition_id: route.transition_id, route_id: route.route_id, model: route.model,
      provider_thread_id: thread, written,
    });
  }
  return { ok: true, route, written };
}

/**
 * The refusal message. ONE sentence, and the picker is the way out (server.js's
 * RESUME_BLOCK_MESSAGES and the client's error map both render this same provider id).
 */
function codexProviderMissingMessage(provider) {
  return `This Codex thread was created on gateway provider \`${String(provider || '')}\`; pick a model for this session to relaunch it.`;
}

/**
 * The launch-time hook, called by provider-process.js when a Codex lead is about to be
 * spawned natively on a resume thread (no `_launchLeadRoute` object and no route row). Returns
 * `{ native: true }` when the thread's stored provider is servable natively, `{ target }` when
 * the journal repaired a route (the caller runs its routed branch unchanged), or `{ refused: true }`
 * after the deterministic resume block was recorded and the client told.
 */
async function gateNativeCodexLaunch({ sessionId, threadId, env = {}, preparedLaunchPlan = null, dbModule,
  recordSessionDiagnostic, markSessionResumeBlocked, ws = null, wsSend = null } = {}) {
  const codexHome = env.CODEX_HOME || (env.HOME ? path.join(env.HOME, '.codex') : null);
  const threadRead = readCodexThreadProvider({
    threadId, codexHome, homeDir: env.HOME || null,
    rolloutPath: preparedLaunchPlan?.resume?.rolloutInfo?.rolloutPath
      || preparedLaunchPlan?.resume?.preflight?.transcriptPath || null,
  });
  const threadClass = classifyCodexThreadProvider({ ...threadRead, codexHome });
  if (threadClass.native) return { native: true };
  const reconciled = await reconcileLeadRouteFromJournal({ ctmSessionId: sessionId, threadId, dbModule, recordSessionDiagnostic });
  if (reconciled.ok) {
    return { target: { routeId: reconciled.route.route_id, model: reconciled.route.model, contextWindow: null } };
  }
  if (typeof recordSessionDiagnostic === 'function') {
    recordSessionDiagnostic(sessionId, 'codex-thread-provider-unservable', {
      provider_thread_id: threadId, provider: threadClass.provider, source: threadRead.source,
      config_providers: threadClass.configProviders.length,
    });
  }
  const message = codexProviderMissingMessage(threadClass.provider);
  if (typeof markSessionResumeBlocked === 'function') {
    markSessionResumeBlocked(sessionId, { code: 'codex_provider_missing', message, agentType: 'codex', deterministic: true }, 'codex-provider-gate');
  }
  if (ws && typeof wsSend === 'function') wsSend(ws, JSON.stringify({ type: 'error', code: 'codex_provider_missing', message }));
  return { refused: true };
}

module.exports = {
  NATIVE_BUILTIN_PROVIDERS,
  readCodexThreadProvider,
  classifyCodexThreadProvider,
  reconcileLeadRouteFromJournal,
  codexProviderMissingMessage,
  gateNativeCodexLaunch,
};

'use strict';

// The never-prompted OpenCode 1.x lead-model switch.
//
// Why this is a SEPARATE controller and not a branch of lib/lead-model-switch.js: the journaled
// Claude/Codex machine is built around an owner tuple, a provider thread and a history handoff.
// An OpenCode 1.x tab that has never been prompted has NONE of those -- its session does not exist
// yet, the owner is null and the resume id is empty -- so it is a distinct request kind,
// `launch_model`, guarded by the process generation instead of `expected_owner`. The switch is
// park -> fresh relaunch with `--model provider/model`, and it settles only on an
// `opencode:message` observation carrying the requested model -- never on argv, never on
// `session.model` alone.
//
// What it deliberately does NOT do:
//   - a v2 binary keeps its `--model`-free argv: the 2.x TUI rejects the flag, so
//     its target rides the inline config + the CTM 2.x plugin's `switch_model` instead.
//   - effort: OpenCode 1.x has no `--variant` on the TUI argv.
//
// A tab WITH a resume id is NO LONGER refused.
// TUI 1.x still keeps the model its last user message recorded and
// still ignores `--model` on a resume (probe, upstream #53806), but a server plugin's
// `chat.message` hook CAN rewrite `output.message.model`. So a prompted v1 tab switches by
// the SAME park + resume relaunch as Claude/Codex, with `lib/opencode-v1-plugin/model-carrier.mjs`
// added to that one relaunch's inline config and the target riding the spawn env (subagent-pick.js's
// opencodeV1CarrierEnv). Settlement is unchanged.
//
// The SAME park + resume relaunch now serves an OpenCode 2.x tab.
// Its target rides the launch's inline
// config `model` and the CTM 2.x plugin's `switch_model` (subagent-pick.js's opencodeV2PluginEnv) --
// never a flag, since the 2.x TUI rejects `--model`. A v2 tab with no resume id is a fresh relaunch.
//
// It reuses the SAME `park` and `restore` primitives the journaled machine uses (the runtime passes
// the same two lambdas), so a relaunch is one park and one restore, exactly as Claude's is.

const crypto = require('node:crypto');
const { publicSessionModelRequest } = require('./session-model-action-preconditions');
const { leadWireAgent } = require('./lead-wire-agent');
const { OPENCODE_LEAD_MODEL_REF } = require('./session-create/opencode-lead-provider');

const SESSION_NOT_FOUND = 'session_not_found';
const FLIGHT_KEY = 'relaunching';
const MAX_MODEL_ID_LENGTH = 200;
const MAX_ROUTE_ID_LENGTH = 200;
const MAX_CLIENT_REQUEST_ID_LENGTH = 128;

// The sentence each refusal carries, so every client shows a reason instead of a bare HTTP status
// (the shared presenter prefers its own sentence for a code it knows, then this `message`).
const REFUSAL_MESSAGES = Object.freeze({
  invalid_request_kind: 'This OpenCode tab can only switch at launch; reopen the model picker and try again.',
  invalid_route_id: 'The gateway route this pick carried was not usable. Reopen the model picker and try again.',
  lead_route_invalid: 'That gateway route is not available for this lead right now.',
  model_owner_changed: 'This OpenCode tab restarted since the picker opened. Reopen the picker and try again.',
  lead_switch_busy: 'OpenCode is busy right now, so nothing was restarted. Try again in a moment.',
  lead_switch_in_flight: 'A model switch for this tab is already running.',
  opencode_catalog_unavailable: 'OpenCode could not list its models, so nothing was restarted.',
  lead_switch_park_failed: 'CTM could not stop this OpenCode tab to restart it, so it keeps its current model.',
  lead_switch_restore_failed: 'OpenCode did not restart on the new model.',
  lead_switch_not_cancellable: 'There is no pending model switch to cancel.',
});
// Park refusals that only mean "not right now" (the journaled machine requeues these, lib/lead-model-switch.js
// REQUEUE_PARK_CODES): a busy/protected tab or the post-boot restore window. A draft or a non-resumable
// tab is a real refusal and is reported as such (a relaunch park ignores the pin).
const TRANSIENT_PARK_CODES = new Set(['session_protected', 'park_race_protected']);
const NON_TRANSIENT_PROTECTIONS = require('./park-relaunch-policy').RELAUNCH_REFUSING_PROTECTIONS;

function refusal(status, code, extra = {}) {
  const message = REFUSAL_MESSAGES[code];
  return { ok: false, status, code, ...(message ? { message } : {}), ...extra };
}

// The session's observed model in the SAME `provider/model` spelling a catalog row carries.
// `session.model_id` may already be qualified (`moonshotai/kimi-k3`) or bare (`kimi-k3`) with the
// provider kept separately; only the bare form is qualified here.
function observedModelValue(session) {
  const raw = String((session && session.model_id) || '').trim();
  if (!raw) return '';
  if (raw.includes('/')) return raw;
  const provider = String((session && session.model_provider) || '').trim();
  return provider ? `${provider}/${raw}` : raw;
}

/**
 * @param {object} deps
 * @param {(id: string) => ({ agent: string|null, resumeId?: string, live?: boolean, processGeneration?: number }|null)} deps.getSessionInfo
 * @param {(id: string) => (object|null)} deps.getSession   the live session object (model_id/model_provider/model_source/model_observed_at)
 * @param {(opts: { bin: string, env: object }) => Promise<object|null>} deps.opencodeVersion
 * @param {(opts: { bin: string, env: object }) => Promise<object[]>} deps.listModels  `opencodeCatalog`
 * @param {(id: string, opts: object) => Promise<object>} deps.park   the runtime's parkSession lambda
 * @param {(id: string, opts: object) => Promise<boolean>} deps.restore the runtime's restore lambda
 * @param {(id: string) => Promise<boolean>} deps.isIdle
 * @param {(frame: object) => void} deps.broadcast
 * @param {(agent: string, routeId: string, modelId: string, sessionId: string) => Promise<object>} [deps.resolveLeadRoute]
 *   the runtime's shared routed-target resolver (the SAME lambda the journaled machine calls): it logs
 *   refusals and returns `{ ok:true, display, contextWindow, deployment, profileFingerprint, … }` or
 *   `{ ok:false, reason, message }`.
 * @param {(sessionId: string) => (object|null)} [deps.getLeadRoute]  the session's stored lead-route row, or null.
 * @param {(sessionId: string, agent: string, route: object|null) => Promise<void>} [deps.persistLeadRoute]
 *   writes (route) or clears (null) the session's lead-route row — the journaled machine's own lambda.
 * @param {(id: string, kind: string, detail: object) => void} [deps.diagnostic]
 * @param {() => number} [deps.now]
 * @param {() => string} [deps.newId]
 */
function createOpencodeLaunchModel({
  getSessionInfo, getSession, opencodeVersion, listModels,
  park, restore, isIdle, broadcast, diagnostic = null,
  resolveLeadRoute = null, getLeadRoute = null, persistLeadRoute = null,
  now = Date.now, newId = () => crypto.randomUUID(),
} = {}) {
  // One entry per session: a later request for the same tab REPLACES the previous one (terminal or
  // not), so the map is bounded by the number of live OpenCode tabs.
  const entries = new Map();

  // The session's launch env, when the observation pipeline captured one. The version probe must ask
  // the SAME `opencode` the tab launched -- a PATH-only lookup could answer for a different install.
  function launchEnvFor(sessionId) {
    const session = getSession(String(sessionId || ''));
    const overrides = session && session._launchEnvOverrides;
    if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
      return { ...process.env, ...overrides };
    }
    return process.env;
  }

  async function readVersion(sessionId) {
    try { return await opencodeVersion({ bin: 'opencode', env: launchEnvFor(sessionId) }); }
    catch (error) {
      void error; /* REPORT: an unusable probe is "unknown version", which is read-only */
      return null;
    }
  }

  // The session's stored lead-route row, or null. Optional dep: a harness without it simply never has a
  // route (the legacy behaviour), and a throwing reader is treated as "no route" rather than a crash.
  function readLeadRoute(sessionId) {
    if (typeof getLeadRoute !== 'function') return null;
    try { return getLeadRoute(String(sessionId || '')) || null; }
    catch (error) { void error; return null; }
  }

  /**
   * How this tab may switch, decided per launch from the installed binary, never guessed.
   * @returns {Promise<{ line: 'v1'|'v2'|null, switch_mode: 'fresh_relaunch'|'resume_relaunch'|'read_only', reason: string, process_generation?: number }>}
   */
  async function sessionMode(sessionId) {
    const info = getSessionInfo(String(sessionId || ''));
    if (!info || info.agent !== 'opencode') return { line: null, switch_mode: 'read_only', reason: 'opencode_version_unknown' };
    const version = await readVersion(sessionId);
    if (!version || (version.line !== 'v1' && version.line !== 'v2')) {
      return { line: null, switch_mode: 'read_only', reason: 'opencode_version_unknown' };
    }
    // `process_generation` is the CAS token the client echoes as `expected_process_generation`.
    const processGeneration = Number(info.processGeneration || 0);
    // A live 2.x tab switches by the SAME park + resume relaunch Claude/Codex and 1.x use. The
    // target rides the launch's inline config `model` + plugin `switch_model`, never a flag:
    // the 2.x TUI rejects `--model`, so nothing may reach a v2 argv. Without a resume id there is no
    // conversation to continue, so the relaunch is fresh (the config model seeds it).
    if (version.line === 'v2') {
      return { line: 'v2', switch_mode: info.resumeId ? 'resume_relaunch' : 'fresh_relaunch', reason: '', process_generation: processGeneration };
    }
    // A prompted v1 tab switches by park + resume relaunch, with the model carrier riding that one
    // relaunch (the TUI keeps sending its recorded model, and the carrier rewrites it). A native pick
    // rides `launchModelOverride`; a routed pick rides `launchLeadRoute` (the fixed ref ctm-lead/lead).
    if (info.resumeId) return { line: 'v1', switch_mode: 'resume_relaunch', reason: '', process_generation: processGeneration };
    return { line: 'v1', switch_mode: 'fresh_relaunch', reason: '', process_generation: processGeneration };
  }

  function frame(entry) {
    return { type: 'lead-model-request', request: publicSessionModelRequest(entry.req) };
  }

  function report(entry) {
    if (typeof diagnostic !== 'function') return;
    try {
      diagnostic(entry.req.ctm_session_id, `opencode-launch-model-${entry.req.state}`, {
        client_request_id: entry.req.client_request_id, model_id: entry.req.model_id,
        reason: entry.req.reason, detail: entry.req.detail,
      });
    } catch { /* expected: a diagnostic sink failure must not change the switch verdict */ }
  }

  // A refusal that PRE-DATES the park: nothing was started, so the placeholder entry must not
  // survive as a request the client would later read back as its own.
  function withdraw(entry) {
    if (entry && entry.controller) entry.controller.abort();
    if (entry && entries.get(entry.req.ctm_session_id) === entry) entries.delete(entry.req.ctm_session_id);
  }

  function failEntry(entry, reason, detail) {
    entry.req.state = 'failed';
    entry.req.phase = 'failed';
    entry.req.reason = reason;
    entry.req.detail = String(detail || '').slice(0, 200);
    entry.req.cancellable = false;
    entry.req.settled_at = now();
    report(entry);
    broadcast(frame(entry));
  }

  /**
   * Settle an `awaiting_turn` request from the session's own observation fields. Only an
   * `opencode:message` observation NEWER than the relaunch counts; anything else leaves it waiting.
   */
  function settle(entry) {
    if (!entry || entry.req.state !== 'awaiting_turn') return;
    const session = getSession(entry.req.ctm_session_id);
    if (!session) return;
    if (String(session.model_source || '') !== 'opencode:message') return;
    const at = Number(session.model_observed_at || 0);
    if (!Number.isFinite(at) || at <= Number(entry.req.relaunched_at || 0)) return;
    const observed = observedModelValue(session);
    entry.req.observed_model = observed || null;
    entry.req.observed_source = 'opencode:message';
    entry.req.cancellable = false;
    entry.req.settled_at = now();
    // A routed target launches the fixed ref `ctm-lead/lead` (the gateway provider's alias), NOT the
    // route's model id, so a routed request settles on the ref. Every other target settles on its own id.
    const expected = entry.expectedObserved || entry.req.model_id;
    if (observed && observed === expected) {
      entry.req.state = 'succeeded';
      entry.req.phase = 'succeeded';
      entry.req.reason = null;
      entry.req.detail = '';
    } else {
      entry.req.state = 'failed';
      entry.req.phase = 'failed';
      entry.req.reason = 'observed_model_mismatch';
      entry.req.detail = '';
    }
    report(entry);
    broadcast(frame(entry));
  }

  /**
   * A never-prompted OpenCode 1.x switch request. Validations run in the fixed order, and the
   * entry is installed SYNCHRONOUSLY once the cheap refusals are out of the way, so two concurrent
   * requests can never both reach `park` (exactly one park for N concurrent requests).
   * @returns {Promise<{ ok:true, request: object }|{ ok:false, status:number, code:string }>}
   */
  async function request(sessionId, body) {
    const id = String(sessionId || '');
    const info = getSessionInfo(id);
    // 1. This controller is only ever reached for an OpenCode tab; anything else is the runtime's
    //    routing bug, and the honest answer is the same 404 the router would have produced.
    if (!info || info.agent !== 'opencode') return refusal(404, SESSION_NOT_FOUND);
    const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    // 2. A default-scope write is not what this kind offers; a missing/unknown scope is invalid.
    if (input.scope === 'session+default') return refusal(400, 'lead_default_unsupported', { agent: 'opencode' });
    if (input.scope !== 'session') return refusal(400, 'invalid_scope');
    // 3. The distinct request kind: a launch-time model, never an in-place switch.
    if (input.request_kind !== 'launch_model') return refusal(400, 'invalid_request_kind');
    // 4. Bounded target + idempotency key.
    const modelId = input.model_id;
    if (typeof modelId !== 'string' || !modelId.length || modelId.length > MAX_MODEL_ID_LENGTH) {
      return refusal(400, 'invalid_model_id');
    }
    // 4b. An OPTIONAL gateway route id. Present = a ROUTED target: the pick names one of Memda's
    //     shared routed rows, proven by the same resolver the journaled machine uses, never the
    //     `opencode models` catalog (a gateway model is not in the CLI's own list).
    const routeId = input.route_id;
    if (routeId != null && (typeof routeId !== 'string' || !routeId.length || routeId.length > MAX_ROUTE_ID_LENGTH)) {
      return refusal(400, 'invalid_route_id');
    }
    const routed = typeof routeId === 'string' && routeId.length > 0;
    const clientRequestId = input.client_request_id;
    if (typeof clientRequestId !== 'string' || !clientRequestId.length
        || clientRequestId.length > MAX_CLIENT_REQUEST_ID_LENGTH) {
      return refusal(400, 'invalid_request');
    }
    // 5. Capability of the INSTALLED binary. A prompted v1 or v2 tab switches by the SAME park +
    //    resume relaunch: its model rides the launch's carrier — the 1.x
    //    plugin env, injected by the spawn path from `launchModelOverride` / `launchLeadRoute` — or the
    //    2.x inline config + plugin `switch_model`, native and routed alike. Only an unreadable binary
    //    has nothing to offer.
    const storedRoute = readLeadRoute(id);
    const mode = await sessionMode(id);
    if (mode.switch_mode === 'read_only') return refusal(409, 'lead_switch_unsupported', { reason: mode.reason });
    // 6. A parked/deferred tab has no process to relaunch.
    if (!info.live) return refusal(409, 'lead_switch_unsupported', { reason: 'not_live' });
    // 7. The process-generation CAS: the client's generation must still be the running one.
    if (String(input.expected_process_generation) !== String(info.processGeneration)) {
      return refusal(409, 'model_owner_changed');
    }
    // 8. Idempotent replay of the SAME request, or a switch already in flight.
    const existing = entries.get(id);
    if (existing && existing.req.client_request_id === clientRequestId) {
      return { ok: true, request: publicSessionModelRequest(existing.req) };
    }
    if (existing && existing.req.state === FLIGHT_KEY) return refusal(409, 'lead_switch_in_flight');

    const entry = {
      req: {
        id: newId(), ctm_session_id: id, client_request_id: clientRequestId, agent: 'opencode',
        model_id: modelId, effort: null, effort_only: false, scope: 'session',
        ...(routed ? { route_id: routeId } : {}),
        state: FLIGHT_KEY, phase: FLIGHT_KEY, reason: null, detail: '', cancellable: false,
        requested_at: now(), relaunched_at: null, settled_at: null,
        observed_model: null, observed_source: null,
      },
      // A routed launch runs the fixed ref `ctm-lead/lead`, so its observation settles on the REF, not
      // the route's model id. Private to the entry — never in the public request shape.
      expectedObserved: routed ? OPENCODE_LEAD_MODEL_REF : modelId,
      // The shared routed resolver requires an AbortSignal (its profile step throws "AbortSignal
      // required" without one); a pre-park withdraw aborts it.
      controller: new AbortController(),
    };
    // Installed SYNCHRONOUSLY, BEFORE the catalog/idle awaits below: a second request arriving while
    // this one is between validation and park must see it (and be told `lead_switch_in_flight`).
    // It is NOT broadcast yet: a refusal below withdraws it silently, so no viewer may have seen it.
    entries.set(id, entry);

    // 9. Target proof. A ROUTED target is proven by the SHARED resolver (existence / enabled / routable /
    //    servable-for-this-agent + the model in Memda's coding catalog) — never the CLI's own list. A
    //    NATIVE target is proven by the `opencode models` catalog: the CLI stores anything, so the
    //    pick is what proves the id is real. An unreadable catalog is its own typed refusal, not an empty 400.
    let resolved = null;
    if (routed) {
      if (typeof resolveLeadRoute !== 'function') {
        withdraw(entry);
        return refusal(400, 'lead_route_invalid', { reason: 'route_invalid', message: '' });
      }
      let v;
      try { v = await resolveLeadRoute('opencode', routeId, modelId, id, { signal: entry.controller.signal }); }
      catch (error) { v = { ok: false, reason: 'route_invalid', message: String(error && error.message || error).slice(0, 200) }; }
      if (entries.get(id) !== entry) return refusal(409, 'lead_switch_in_flight');
      if (!v || !v.ok) {
        withdraw(entry);
        return refusal(400, 'lead_route_invalid', { reason: (v && v.reason) || 'route_invalid', message: (v && v.message) || '' });
      }
      resolved = v;
    } else {
      let rows;
      try {
        rows = await listModels({ bin: 'opencode', env: launchEnvFor(id) });
      } catch (error) {
        void error; /* REPORT: the refusal below names the code; the cause never reaches the client */
        withdraw(entry);
        return refusal(503, 'opencode_catalog_unavailable');
      }
      if (entries.get(id) !== entry) return refusal(409, 'lead_switch_in_flight');
      if (!Array.isArray(rows) || !rows.some((row) => String(row && row.value) === modelId)) {
        withdraw(entry);
        return refusal(400, 'lead_model_not_switchable', { model_id: modelId });
      }
    }
    // 10. Relaunching WOULD interrupt a busy tab, so the same idle verdict Claude/Codex use applies.
    const idle = await isIdle(id);
    if (entries.get(id) !== entry) return refusal(409, 'lead_switch_in_flight');
    if (idle !== true) {
      withdraw(entry);
      return refusal(409, 'lead_switch_busy');
    }

    // Park, then relaunch with the model on the ONE launch's argv. No user config is written.
    // A THROWN park/restore is a refusal too: leaving the entry in `relaunching` would block this tab
    // forever (the in-flight guard), so every exit below is a terminal state.
    let parked;
    try { parked = await park(id, { manual: true, relaunch: true, reason: 'model' }); }
    catch (error) {
      const code = String((error && error.message) || error || 'park_failed').slice(0, 200);
      failEntry(entry, 'park_refused', code);
      return refusal(409, 'lead_switch_park_failed', { park_code: 'park_threw' });
    }
    if (!parked || parked.ok === false) {
      const code = String((parked && (parked.code || parked.reason)) || 'park_failed');
      const protections = Array.isArray(parked && parked.protections) ? parked.protections : [];
      if (TRANSIENT_PARK_CODES.has(code) && !protections.some((p) => NON_TRANSIENT_PROTECTIONS.has(p))) {
        // Nothing was stopped: the tab is busy or inside CTM's post-boot restore window. Withdraw the
        // never-broadcast entry and answer "busy", with the time the window ends when park knows it.
        withdraw(entry);
        const retryAt = Number(parked && parked.retryAt);
        return refusal(409, 'lead_switch_busy', { park_code: code, protections,
          ...(Number.isFinite(retryAt) && retryAt > 0 ? { retry_at: retryAt } : {}) });
      }
      failEntry(entry, 'park_refused', code);
      // `code` is the refusal's own identity; the park's reason rides `park_code` (the same field
      // name the journaled machine records), so neither can overwrite the other.
      return refusal(409, 'lead_switch_park_failed', { park_code: code });
    }
    if (routed) entry.req.route_display = resolved.display || '';
    let started;
    // A NATIVE pick relaunches with `--model <id>`; a ROUTED pick hands the spawn path a `launchLeadRoute`
    // object (gateway ref + env + configPatch), exactly as a routed Claude/Codex lead does. A native pick
    // on a tab that HAS a stored route passes an EXPLICIT `launchLeadRoute: null`, so the spawn path clears
    // the row instead of re-applying the route the user just left.
    const restoreOpts = routed
      ? { launchLeadRoute: {
        routeId, model: modelId,
        display: resolved.display || modelId,
        contextWindow: resolved.contextWindow != null ? resolved.contextWindow : (resolved.deployment?.contextTokens ?? null),
      } }
      : (storedRoute ? { launchModelOverride: modelId, launchLeadRoute: null } : { launchModelOverride: modelId });
    try { started = await restore(id, restoreOpts); }
    catch (error) {
      void error; /* REPORT: the failure path below records the terminal state */
      started = false;
    }
    // The tab is parked: from here on every exit is a broadcast state, so the first frame viewers see
    // is one that will be followed by its outcome (a refusal before this point broadcasts nothing).
    broadcast(frame(entry));
    if (started !== true) {
      failEntry(entry, 'restore_failed', 'restore_refused');
      return refusal(409, 'lead_switch_restore_failed');
    }
    entry.req.state = 'awaiting_turn';
    entry.req.phase = 'awaiting_turn';
    entry.req.relaunched_at = now();
    entry.req.cancellable = true;
    // The session's lead-route row follows the switch, so the NEXT resume re-applies it: a routed
    // target writes the row (the same field set the journaled machine persists) and a native target on a
    // routed tab clears it. A write failure is REPORTED via `diagnostic` and never fails the switch — the
    // relaunched process already carries the target.
    if ((routed || storedRoute) && typeof persistLeadRoute === 'function') {
      try {
        if (routed) {
          await persistLeadRoute(id, leadWireAgent('opencode'), {
            routeId, model: modelId, display: resolved.display || modelId,
            contextWindow: resolved.contextWindow != null ? resolved.contextWindow : (resolved.deployment?.contextTokens ?? null),
            profileFingerprint: resolved.profileFingerprint || null,
            factsRevision: resolved.deployment?.factsRevision || null,
            processGeneration: resolved.processGeneration || null,
            transitionId: null,
          });
        } else {
          await persistLeadRoute(id, leadWireAgent('opencode'), null);
        }
      } catch (error) {
        if (typeof diagnostic === 'function') {
          try { diagnostic(id, 'opencode-launch-model-persist-route-failed', { message: String((error && error.message) || error).slice(0, 200) }); }
          catch { /* expected: a diagnostic sink failure must not change the switch verdict */ }
        }
      }
    }
    broadcast(frame(entry));
    return { ok: true, request: publicSessionModelRequest(entry.req) };
  }

  /** The public request for this tab, settled lazily (the poll path), or null. */
  function get(sessionId) {
    const entry = entries.get(String(sessionId || ''));
    if (!entry) return null;
    if (entry.req.state === 'awaiting_turn') settle(entry);
    return publicSessionModelRequest(entry.req);
  }

  /** Cancelling an unconfirmed switch abandons the REQUEST; the relaunched process keeps running. */
  function cancel(sessionId) {
    const entry = entries.get(String(sessionId || ''));
    if (!entry || entry.req.state !== 'awaiting_turn') {
      return { ok: false, status: 409, code: 'lead_switch_not_cancellable' };
    }
    entry.req.state = 'cancelled';
    entry.req.phase = 'cancelled';
    entry.req.cancellable = false;
    entry.req.settled_at = now();
    broadcast(frame(entry));
    return { ok: true, request: publicSessionModelRequest(entry.req) };
  }

  /**
   * A model observation for this tab arrived (the runtime calls this on a status edge). Settles an
   * `awaiting_turn` request from the session's own fields, so a switch completes without a poll.
   */
  function notifyObservation(sessionId) {
    settle(entries.get(String(sessionId || '')));
  }

  return { request, get, cancel, sessionMode, notifyObservation };
}

module.exports = { createOpencodeLaunchModel, observedModelValue };

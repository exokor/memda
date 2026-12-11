'use strict';

// Reads the stored delegate-model rungs that apply to ONE lead:
// its session pick, keyed by the lead's CTM session id,
// and the default for its agent. The lead identifies itself with a provider thread id or a
// CTM session id (resolveDelegateParentAgentSessionId); CTM's own parent resolver turns
// either into the CTM session id the picker wrote the row under.
const store = require('../brain/delegate-model-prefs-store');
const {
  nativeLaunchConstraints, DSH_LEAD_AGENT, DSH_ROUTED_ONLY_NEXT_STEP, NATIVE_DELEGATE_HARNESS_MISMATCH,
} = require('./native-delegate-selection');

// The lead's applied native launch constraints: what the RUNNING lead process forces for its
// native subagents, as projected by CTM's own parent lookup. `null` means the
// lookup did not run or did not answer -- unknown, NEVER a fabricated 'known' constraint. A value
// that did arrive is whitelisted through the same sanitizer the native guard uses, so no raw
// session property from the HTTP body can travel onward.
const UNKNOWN_NATIVE_LAUNCH = null;

// A parent lookup that
// FAILED is not evidence that the lead has no stored pick. It means the session row was never
// read, so falling through to the agent default (or the vendor rung) would silently run a model
// the lead never chose. The call is refused with this bounded code instead, and the remedy is to
// restore CTM and retry the SAME delegation. The message carries exactly these three fields --
// never the caller id, a key, the exception text, a response body, a model or a URL.
const LOOKUP_UNAVAILABLE_CODE = 'delegate_parent_lookup_unavailable';
const LOOKUP_UNAVAILABLE_NEXT_STEP = 'Restore the CTM connection and retry the same delegation.';
// The lookup-failure REPORT line is static and bounded: it names the condition, never the
// exception (a CTM error body can carry a URL, a token or request text).
const LOOKUP_FAILED_WARNING = '[delegate-prefs] lead session lookup failed (lookup_failed)';

function parentLookupUnavailable() {
  return Object.assign(new Error(JSON.stringify({
    error: LOOKUP_UNAVAILABLE_CODE,
    parent_resolution: 'lookup_failed',
    next_step: LOOKUP_UNAVAILABLE_NEXT_STEP,
  })), { code: LOOKUP_UNAVAILABLE_CODE });
}

// The ladder is keyed
// by the LEAD's OWN agent -- the agent of the session row the parent lookup resolved -- never by the
// worker harness the caller happens to ask for. The store is the ONE owner of the agent list, so a
// lead agent joins this derivation by joining store.AGENTS (dsh did).
const STORE_AGENTS = new Set(store.AGENTS);

// `needSession: false` (the call named its own route/model) skips the CTM lookup: only the agent
// default is still read, for the route tie-break.
//
// Per-task-class delegate default: `taskClass` is
// the class the delegate call carried (`args.task.class`). When it is one the store keys on, the two
// CLASS-scoped rows (`session:<id>:<class>`, `default:<agent>:<class>`) are read beside the bare
// ones and fold ABOVE them. A value outside the enum is not a scope key and is ignored -- the fold
// then reads exactly the bare rows, so a call with no class, or with no class row stored, resolves
// identically to before the class rungs existed.
async function readLeadDelegatePrefs({ db, agent, parentAgentSessionId, lookupParent, timeoutMs, needSession = true, taskClass } = {}) {
  // The historical derivation from the caller's worker harness: a Codex worker means a Codex lead
  // asked, anything else a Claude one. It STAYS the fallback -- it is the only signal available when
  // the parent lookup did not answer (no lookup, an unreachable CTM, or an unresolved lead).
  let leadAgent = agent === 'codex' ? 'codex' : 'claude';
  const raw = String(parentAgentSessionId || '').trim();
  let ctmSessionId = '';
  let parentResolution = 'unresolved';
  let nativeSubagentLaunch = UNKNOWN_NATIVE_LAUNCH;
  let lookupFailed = false;
  if (needSession && raw && typeof lookupParent === 'function') {
    let found;
    // ONLY the lookup itself is guarded: a store read (or anything else) failing is never
    // reclassified as "CTM was unreachable" and never folded into a default.
    try {
      found = await lookupParent(raw, { timeoutMs });
    } catch {
      // REPORT: CTM unreachable for the lookup. The raw id is the CTM session id whenever the
      // lead was launched by CTM (CTM_SESSION_ID), so the session row is still tried under it --
      // but the launch constraints stay UNKNOWN: an unreadable lookup is not evidence that the
      // running lead pins (or does not pin) anything, and must never become a fake constraint.
      console.warn(LOOKUP_FAILED_WARNING);
      ctmSessionId = raw;
      parentResolution = 'lookup_failed';
      nativeSubagentLaunch = UNKNOWN_NATIVE_LAUNCH;
      lookupFailed = true;
    }
    if (!lookupFailed) {
      ctmSessionId = String((found && found.parent_ctm_session_id) || '');
      parentResolution = String((found && found.parent_resolution) || 'unresolved');
      // The SAME lookup that resolved the lead carries its launch metadata; a response without it
      // (an older CTM, or a lead that is not live) stays unknown rather than being inferred, and a
      // lookup that resolved NO session has no running lead to describe -- unknown either way.
      nativeSubagentLaunch = ctmSessionId ? nativeLaunchConstraints(found && found.native_subagent_launch) : UNKNOWN_NATIVE_LAUNCH;
      // The resolved LIVE lead's own harness is the ladder's agent whenever it is one the store
      // keys on -- an OpenCode lead reads default:opencode and a DeepSeek Harness lead default:dsh,
      // exactly as they wrote them. A value this module cannot classify (an older CTM, or a lead
      // whose agent is not projected) leaves the derivation above in place rather than inventing an
      // agent -- which is why CTM must PROJECT `dsh` in native_subagent_launch.agent.
      if (nativeSubagentLaunch && STORE_AGENTS.has(nativeSubagentLaunch.agent)) leadAgent = nativeSubagentLaunch.agent;
    }
  }
  // The session row is read exactly ONCE, and the raw-id fallback above shares this one read: the
  // refusal below must decide on the SAME row the caller would otherwise have been answered with.
  const validSessionKey = ctmSessionId && store.isValidScopeKey(`session:${ctmSessionId}`) ? `session:${ctmSessionId}` : '';
  const session = validSessionKey ? store.getDelegatePref(db, validSessionKey) : null;
  // The class-scoped rows, read under the same validity rules as the bare ones (an id the store
  // cannot validate has no class row either) and on their OWN keys -- `session:<id>:<class>` is a rung
  // even when the bare `session:<id>` row was never written. `klass` is '' -- no class rung at all --
  // for a class outside the enum, so an unknown token is never reinterpreted as a scope key.
  const klass = store.TASK_CLASSES.includes(taskClass) ? taskClass : '';
  const sessionClass = klass && validSessionKey ? store.getDelegatePref(db, `${validSessionKey}:${klass}`) : null;
  const defaultClass = klass ? store.getDelegatePref(db, `default:${leadAgent}:${klass}`) : null;
  // The lookup failed AND neither that exact raw-id row nor its class-scoped sibling exists,
  // so nothing was read -- the stored pick is UNKNOWN, not absent. Refuse before the default rung is
  // even read, so no model is substituted and no route listing is fetched.
  if (lookupFailed && !session && !sessionClass) throw parentLookupUnavailable();
  return {
    agent: leadAgent,
    ctmSessionId,
    parentResolution,
    nativeSubagentLaunch,
    session,
    default: store.getDelegatePref(db, `default:${leadAgent}`),
    sessionClass,
    defaultClass,
    taskClass: klass,
  };
}

// The dsh
// bottom rung (delegate-vendor-default.js) is `{lane:'inherit-lead'}`: "the LEAD's own routed
// pair". This is the ONE function that answers it, and the only input it may use is the lead's
// own projection from the SAME parent lookup that resolved the ladder -- the sanitized
// native_subagent_launch ({agent, route_id, model_id, ...}, native-delegate-selection.js). PURE.
//
// WHY NOT A NATIVE HELPER: dsh has no native lane at all (native-delegate-selection.js --
// CTM cannot pin dsh's own sub-agent tool), so "inherit" here can only mean a ROUTED worker on the
// pair the lead itself runs on. The pair is returned as a routed rung and then resolved by the
// ordinary routed path in worker-delegate-args.js -- resolveRoutedPair still checks it against the
// live route listing, so this never bypasses route validation and never invents a model.
//
// An unreadable pair (`null`/absent projection, a lead the lookup could not describe, a CTM too
// old to project the two fields) is NOT an invitation to substitute VENDOR_DEFAULT.claude: the call
// is refused with the EXISTING native_delegate_harness_mismatch code and the routed-only
// sentence, reason `lead_route_unknown`. No model is chosen, and nothing is launched.
const INHERIT_LEAD_LANE = 'routed';
const INHERIT_LEAD_SOURCE = 'inherit_lead';
const INHERIT_LEAD_ROUTE_UNKNOWN = 'lead_route_unknown';

/**
 * @param {{leadSession?:{agent?:string,route_id?:string,model_id?:string}|null}} input
 *   `leadSession` is the sanitized projection of the resolved LIVE lead (prefs.nativeSubagentLaunch).
 * @returns {{ok:true, lane:'routed', route_id:string, model:string, source:'inherit_lead'}
 *   | {ok:false, code:'native_delegate_harness_mismatch', configured_agent:'dsh',
 *      reason:'lead_route_unknown', next_step:string}}
 *   The ok shape is a LADDER RUNG VALUE, named the way every other rung names its pair
 *   (delegate-vendor-default.js rungValue: `route_id` + `model`), because that is what
 *   worker-delegate-args.js feeds to its ordinary routed path -- which is what turns it into the
 *   final `{lane:'routed', route, model, source:'inherit_lead'}` answer, route and all.
 */
function resolveInheritLead({ leadSession } = {}) {
  const lead = leadSession && typeof leadSession === 'object' && !Array.isArray(leadSession) ? leadSession : null;
  // The rung exists for a dsh LEAD only: any other harness here would mean the fold handed this
  // function something it was not asked about, and answering it would invent a rung.
  const isDshLead = !!lead && lead.agent === DSH_LEAD_AGENT;
  const routeId = isDshLead && typeof lead.route_id === 'string' ? lead.route_id.trim() : '';
  const model = isDshLead && typeof lead.model_id === 'string' ? lead.model_id.trim() : '';
  if (routeId && model) return { ok: true, lane: INHERIT_LEAD_LANE, route_id: routeId, model, source: INHERIT_LEAD_SOURCE };
  return {
    ok: false,
    code: NATIVE_DELEGATE_HARNESS_MISMATCH,
    configured_agent: DSH_LEAD_AGENT,
    reason: INHERIT_LEAD_ROUTE_UNKNOWN,
    next_step: DSH_ROUTED_ONLY_NEXT_STEP,
  };
}

module.exports = { readLeadDelegatePrefs, resolveInheritLead };

/* ===================================================================
   CtmSessionModelPicker — native model presentation plus Claude / Codex / OpenCode controls.

   The chip is ONE button, [ lead · effort  ⇢ delegate · effort ⌄ ] [-> usage]. A click opens
   CtmModelPicker (public/js/model-picker.js) on the Lead role, with a "Which model do you want to set?"
   role switch first; every role's detail pane has an Effort row built from the server's levels:
     Lead tab     rows = only models THIS CLI can switch to (GET /api/sessions/:id/lead-model/options),
                  Apply = POST /api/sessions/:id/lead-model (a REQUEST the CLI confirms on its next turn).
     Delegate tab rows = "Same as lead" + the vendor's native subagent models + routed worker models
                  (Memda coding catalog), Apply = PUT /api/models/delegate-prefs. An OpenCode lead
                  uses the SAME Delegate tab: its native rows are the CLI's own `provider/model`
                  list, its vendor rung is `{lane:'inherit'}` ("Same as lead" is the vendor default),
                  a native row offers no effort, and its routed rows are the `claude`-servable
                  ones (routed workers for an OpenCode lead run on the claude-code harness). A
                  DeepSeek Harness (dsh) lead uses the SAME Delegate tab, ROUTED-ONLY: no
                  native lane exists for it and its bottom rung is inherit-lead — the
                  lead's own live routed pair, shown as "Same as this tab's model".
   The lead button shows the selected model after the relaunch has started. Until the first
   confirming turn, the separate request note identifies that selection as unverified.
   The previously recorded model remains available in the detail pane.

   Pure builders are exported for node tests; the DOM/runtime half needs the page globals
   (state, getShortModelName, toast, fetchAllModelPages, _delegatedWorkerServableAgents,
   populateModelSwitcher), each reached through host() so a missing one degrades, never throws.

   The Delegate tab's ROW BUILDER and the
   routed-row scan it shares with the Lead tab's "Via gateway" groups live in the classic script
   public/js/session-model-picker-delegate-rows.js, loaded immediately before this one. This file
   still OWNS every rule that module reads and hands them over once, below, via its configure().
   =================================================================== */
(function(root) {
  'use strict';

  var MODEL_PRESENTATION = root.CTMCodingModelPresentation;
  if (!MODEL_PRESENTATION && typeof module === 'object' && module.exports) {
    MODEL_PRESENTATION = require('./coding-session-model-presentation');
  }
  // Split: the Delegate tab's row builder (public/js/session-model-picker-delegate-rows.js, a
  // classic script the page loads immediately BEFORE this one). `typeof require` is checked rather
  // than assumed: a browser-shaped sandbox with a `module` object but no `require` must still load.
  var DELEGATE_ROWS = root.CtmSessionModelPickerDelegateRows
    || (typeof module === 'object' && module.exports && typeof require === 'function' ? require('./session-model-picker-delegate-rows') : null);
  var leadPresentation = MODEL_PRESENTATION.presentLeadModelCompat;
  var AGENT_LABEL = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', dsh: 'DeepSeek Harness' };
  // The agents whose picker has a real Lead tab. OpenCode joins it (its Lead tab is driven
  // by the options body's `opencode` block); Gemini keeps the read-only native tab.
  var SWITCHABLE_AGENTS = { claude: true, codex: true, opencode: true, dsh: true };
  // The chip's lead+delegate CONTROL (a delegate segment, the request note, the owner-scoped reads).
  // Gives an OpenCode lead its Delegate tab and the server's `default:opencode` ladder, so its
  // chip reads the same delegate ladder / request state as Claude's and Codex's instead of the
  // read-only native presentation. Gemini keeps the read-only native tab (never in this map).
  var CHIP_LEAD_CONTROL = { claude: true, codex: true, opencode: true, dsh: true };
  // A DeepSeek Harness lead delegates
  // through ROUTED workers only — CTM cannot pin the model of its own sub-agent tool — so its Delegate
  // tab offers no native lane at all. Its bottom rung is inherit-lead: the lead's OWN live routed
  // pair, resolved server-side (Memda's resolveInheritLead), named here as this tab's own model. The
  // older claude rung ('Sonnet') was an answer no dsh lead could ever launch, so it is never shown.
  var ROUTED_ONLY_AGENTS = { dsh: true };
  var INHERIT_LEAD_LANE = 'inherit-lead';
  var INHERIT_LEAD_LABEL = "Same as this tab's model";
  var SOURCE_LABEL = { session: 'session pick', 'default': 'your default', vendor: 'vendor default' };
  var RUNG_ORDER = ['session', 'default', 'vendor'];
  var MAKER_ORDER = ['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'zai'];
  // Ids Claude Code runs natively (its `--model` aliases or a `claude-` id), so a gateway
  // route for them would be refused as "runs natively" — never a routed Lead row.
  var CLAUDE_ALIASES = ['opus', 'sonnet', 'haiku', 'fable'];
  var ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']; var DSH_EFFORTS = ['', 'off', 'low', 'high', 'max']; // The list a dsh tab OFFERS — the leading '' is the Default choice the shared Effort row draws itself, so the ladders below hand it DSH_EFFORTS.slice(1)
  var ROUTED_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
  var ROLE_HEADING = 'Which model do you want to set?';
  var DELEGATE_TTL_MS = 5 * 60 * 1000;
  var DELEGATE_RETRY_MS = 30 * 1000;

  // ---------- pure helpers ----------
  function agentLabel(agent) { return AGENT_LABEL[agent] || 'this agent'; }
  var delegateRoutePresentation = MODEL_PRESENTATION.createDelegateRoutePresentation(agentLabel);
  var shortProvider = delegateRoutePresentation.shortProvider;
  var routeChipLabel = delegateRoutePresentation.routeChipLabel;
  var hiddenReasonFor = delegateRoutePresentation.hiddenReasonFor;
  var hiddenSummary = delegateRoutePresentation.hiddenSummary;
  var HIDDEN_REASON_LABELS = delegateRoutePresentation.HIDDEN_REASON_LABELS;

  function defaultLabelFor(modelId) {
    var id = String(modelId || '');
    if (/^[a-z]+$/.test(id)) return id.charAt(0).toUpperCase() + id.slice(1); // 'sonnet' -> 'Sonnet'
    return id;
  }

  function effortLabel(value) {
    var v = String(value || '');
    if (v === 'xhigh') return 'Extra high';
    if (v === 'max') return 'Maximum';
    return v ? v.charAt(0).toUpperCase() + v.slice(1) : 'Default';
  }

  // 'Opus 5.5 · high' — the effort part only when known.
  function withEffort(label, effort) { return effort ? label + ' · ' + effort : label; }

  // The routed row's one chip: the route it will PUT, with the route count and the
  // pane opener when there is more than one. `action` is omitted entirely when undefined.
  // The count rides in `suffix` (its own non-shrinking box) so the 180px cap can only cut
  // the label; `ariaLabel` keeps the whole name readable (label first) to a screen reader.
  function routeChip(item, route) {
    var n = Number(item && item.route_count || 0);
    var label = routeChipLabel(route);
    var chip = { text: label, tone: 'route', title: String(route && route.provider_id || '') };
    if (n > 1) { chip.suffix = '▾ ' + n; chip.ariaLabel = label + ' — ' + n + ' routes'; chip.action = 'routes'; }
    return chip;
  }

  // The "is this row the same pick?" rule, shared by the Selected / Your default /
  // Vendor default badges and the banner's key lookup: lane + model, plus the route for
  // a routed pick. `a`/`b` are {lane, model, route_id} pick objects (a row's data or a
  // ladder rung's value); null on either side is never a match.
  function sameDelegatePick(a, b) {
    if (!a || !b) return false;
    if (a.lane !== b.lane) return false;
    if (String(a.model || '') !== String(b.model || '')) return false;
    if (a.lane === 'routed' && String(a.route_id || '') !== String(b.route_id || '')) return false;
    return true;
  }

  // The Delegate tab's status badges for one row. `prefs` = { effective, ladder }.
  // 'Selected' = the row equals the effective (saved) pick; 'Your default' = it equals the
  // default rung; 'Vendor default' = it equals the vendor rung, which is a NATIVE model for
  // Claude/Codex and the INHERIT pick for an OpenCode lead (its vendor rung is
  // `{lane:'inherit'}`, so "Same as lead" IS the vendor default), and the INHERIT-LEAD rung for a
  // dsh lead (its vendor rung is `{lane:'inherit-lead'}`, so "Same as this tab's model" is). Never
  // 'Current', and never
  // 'In use': a saved preference is a selection, not proof that a child ran on it.
  function statusBadges(data, prefs) {
    var ladder = prefs && Array.isArray(prefs.ladder) ? prefs.ladder : [];
    var rung = function(r) { var e = ladder.filter(function(x) { return x.rung === r; })[0]; return e && e.value ? e.value : null; };
    var out = [];
    if (sameDelegatePick(data, prefs && prefs.effective)) out.push({ text: 'Selected', tone: 'ok' });
    if (sameDelegatePick(data, rung('default'))) out.push({ text: 'Your default', tone: 'ok' });
    if (data && (data.lane === 'native' || data.lane === 'inherit' || data.lane === INHERIT_LEAD_LANE) && sameDelegatePick(data, rung('vendor'))) {
      out.push({ text: 'Vendor default', tone: 'gateway' });
    }
    return out;
  }

  // A stored routed pick whose route_id names no catalog route any more. Computed
  // client-side from the catalog the tab already loaded; never a new server field.
  // `catalogItems` is null when the catalog fetch failed (Memda down): unknown is NOT
  // gone — a missing catalog never paints a healthy route as gone. An empty array (a
  // loaded catalog with no such route) is gone.
  function routeGone(pick, catalogItems) {
    if (!pick || pick.lane !== 'routed' || !pick.route_id) return false;
    if (!Array.isArray(catalogItems)) return false;
    return !catalogItems.some(function(item) {
      return (item && Array.isArray(item.routes) ? item.routes : []).some(function(r) {
        return String(r && r.provider_id) === String(pick.route_id);
      });
    });
  }

  // The route pane's per-route facts in words. `identityRoute` is the matching row
  // of the identity projection ({circuit, servable}) or null when it is not loaded yet.
  // `identityRoute.servable` is the route's UPSTREAM API list (e.g. ['openai-chat']), not
  // agent names — map it to agents with servableAgents before checking this pane's agent.
  function routeFacts(route, index, identityRoute, agent) {
    var facts = [];
    if (index === 0) facts.push('preferred');
    if (route && route.has_key === false) facts.push('no key');
    if (identityRoute && identityRoute.circuit && identityRoute.circuit !== 'closed') {
      facts.push(identityRoute.circuit === 'open' ? 'circuit open' : String(identityRoute.circuit));
    }
    if (identityRoute && Array.isArray(identityRoute.servable) &&
        servableAgents({ upstream_apis: identityRoute.servable }).indexOf(agent) < 0) {
      facts.push('not for ' + agentLabel(agent));
    }
    return facts;
  }

  // Route chip count + Lead route choice: a route is (provider_id, model_id), never the
  // provider alone — one provider can carry two model ids (e.g. `portkey-example-route-aws-bedrock`
  // serves `global.zai.glm-5.3` AND `us.zai.glm-5.3`). Every pane comparison, the selected
  // radio, the identity-health join and the pin compare both fields.
  function sameRoute(r, providerId, modelId) {
    return String(r && r.provider_id || '') === String(providerId || '')
      && String(r && r.model_id || '') === String(modelId || '');
  }

  // The Lead row's badge list for one route — the route chip first, then
  // the No-images caveat (a translated route), the context-window chip when known, and Current
  // when this (route_id, model) is the route the session runs on. Extracted from buildLeadRows'
  // makeRow so the controller can rebuild the same list after a pick.
  function leadRoutedBadges(item, route, data, options, presentation) {
    var leadRoute = options && options.lead_route;
    var current = !!(leadRoute && data
      && String(leadRoute.route_id) === String(data.route_id)
      && String(leadRoute.model) === String(data.model)
      && modelMatches(presentation && presentation.modelId, data.model));
    var badges = [routeChip(item, route)];
    if (data && data.chat_translate) badges.push({ text: 'No images', tone: 'caveat', title: 'This route has no image input; pasted images are replaced by a note' });
    var contextWindow = data && data.context_window;
    if (typeof contextWindow === 'number' && contextWindow > 0) badges.push({ text: Math.round(contextWindow / 1000) + 'K ctx', tone: 'kind' });
    if (current) badges.push({ text: 'Current', tone: 'ok' });
    return badges;
  }

  // A probe proved this pair cannot run. Until the
  // re-check is due the row is disabled; once due it is pickable and the pick re-checks on the server.
  function leadRouteCircuit(route) {
    if (!route || route.circuit !== 'open') return null;
    var ms = Number(route.circuit_retry_after_ms);
    var what = route.circuit_error_type === 'auth_error' ? 'account denied this model' : 'route can’t run this model';
    if (Number.isFinite(ms) && ms > 0) {
      return { blocking: true, text: what + ' · rechecks in ' + Math.max(1, Math.ceil(ms / 60000)) + ' min' };
    }
    return { blocking: false, text: 'last check failed · picking re-checks' };
  }

  // The route pane as data — the shared shape both detail nodes render. Identity
  // health is joined by provider_id + '|' + model_id (a provider-only identity row, which carries
  // no model_id, still matches its provider's routes). `data` is the routed row's data, `state`
  // the tab controller's pane state ({ key, identity, loading, error }), `agent` the lead agent.
  function routePaneModel(data, state, agent) {
    if (!data || !state) return null;
    // An OpenCode lead's routed workers run on the claude-code harness, so this pane's
    // servability facts (and its "not for <agent>" disable) speak for `claude`, never for `opencode`.
    var workerAgent = leadWireAgent(agent);
    var identityRoutes = state.identity && Array.isArray(state.identity.routes) ? state.identity.routes : null;
    var byRoute = {};
    var byProvider = {};
    if (identityRoutes) {
      identityRoutes.forEach(function(r) {
        if (!r || r.provider_id == null) return;
        var provider = String(r.provider_id);
        byRoute[provider + '|' + String(r.model_id || '')] = r;
        (byProvider[provider] = byProvider[provider] || []).push(r);
      });
    }
    var routes = Array.isArray(data.routes) ? data.routes : [];
    var perProvider = {};
    routes.forEach(function(r) { var p = String(r && r.provider_id || ''); perProvider[p] = (perProvider[p] || 0) + 1; });
    return {
      loading: !!state.loading,
      error: state.error || '',
      items: routes.map(function(r, i) {
        var providerId = String(r && r.provider_id || '');
        var modelId = String(r && r.model_id || '');
        // Exact (provider, model) health first; a provider whose identity rows carry no model_id
        // (or a route with no model_id of its own) falls back to that provider's single row.
        var identityRoute = null;
        if (identityRoutes) {
          identityRoute = byRoute[providerId + '|' + modelId] || null;
          if (!identityRoute) {
            var candidates = byProvider[providerId] || [];
            if (candidates.length === 1) identityRoute = candidates[0];
          }
        }
        var facts = routeFacts(r, i, identityRoute, workerAgent);
        var meta = Array.isArray(data.route_meta) ? data.route_meta[i] : null;
        return {
          provider_id: providerId,
          model_id: modelId,
          // Two routes on one provider are told apart by the model id.
          label: routeChipLabel(r) + (perProvider[providerId] > 1 ? ' · ' + modelId : ''),
          facts: facts,
          selected: sameRoute(r, data.route_id, data.model),
          disabled: !!(meta && meta.usable === false) || facts.indexOf('not for ' + agentLabel(workerAgent)) >= 0,
        };
      }),
    };
  }

  // What the delegate button shows for an `effective` pref ({lane, model, display, source}).
  // The dsh bottom rung (`{lane:'inherit-lead'}`) names no model at all -- it is the lead's own
  // live pair, so it is worded as this tab's own model, never resolved against `labelFor` (which
  // would render the empty model id, or an old vendor literal like 'Sonnet', as if it were the pick).
  function delegateDisplay(effective, labelFor) {
    if (!effective) return '';
    if (effective.lane === 'inherit') return 'Same as lead';
    if (effective.lane === INHERIT_LEAD_LANE) return INHERIT_LEAD_LABEL;
    if (effective.display) return String(effective.display);
    return (labelFor || defaultLabelFor)(effective.model);
  }

  function delegateEffort(effective) {
    return effective && effective.lane !== 'inherit' && effective.effort ? String(effective.effort) : '';
  }

  function delegateTooltip(effective, labelFor) {
    if (!effective) return 'Delegate model unavailable. Click to open the picker.';
    return 'Delegate: ' + withEffort(delegateDisplay(effective, labelFor), delegateEffort(effective)) + ' · source: ' + (SOURCE_LABEL[effective.source] || effective.source || 'unknown')
      + '. /delegate without a model name uses this.';
  }

  // The native
  // launch status, the /delegate selection summary, the detail's saved-selection / draft / note
  // text and the apply + effort notes are PURE presentation rules and live in
  // coding-session-model-presentation.js, which the desktop and the phone already load. The picker
  // supplies its own words and renders them; it owns no semantic sentence itself. Live semantics:
  // a ROUTED pick whose route/model changes applies to the next subagent with no
  // relaunch; a change of KIND, or a NATIVE model change (an env var / role file at spawn), only
  // applies at the next launch.
  function subagentSourceWords(source) { return SOURCE_LABEL[source] || source || ''; }

  var delegationPresentation = MODEL_PRESENTATION.createDelegationPresentation({
    sourceWords: subagentSourceWords,
    displayFor: delegateDisplay,
    effortOf: delegateEffort,
    withEffort: withEffort,
    samePick: sameDelegatePick,
    routeGone: routeGone,
  });

  function subagentReasonSentence(reason) {
    return delegationPresentation.subagentReasonSentence(reason);
  }

  function subagentLine(projected, effective, agent, labelFor) {
    return delegationPresentation.subagentLine(projected, effective, agent, labelFor);
  }

  function delegateEffortNote(agent, lane) {
    return delegationPresentation.delegateEffortNote(agent, lane);
  }

  // The launch-time pick rides the session projection. It is TOP-LEVEL on a
  // phone card (public/m/model-sheet.js reads `card.lead_route || card.meta.lead_route`) but under
  // `meta` on a desktop session (public/index.html spreads the payload into session.meta). Read
  // both shapes so /m and the desktop pane show the same line.
  function sessionSubagentPick(session) {
    return (session && (session.subagent_pick || (session.meta && session.meta.subagent_pick))) || null;
  }

  // The chip's tooltip and aria-label: "Lead: Opus 5.5, high effort. Delegate: Sonnet, medium
  // effort (vendor default). Click to change." Effort words are left out when unknown.
  function chipSummary(leadLabel, leadEffort, delegateLabel, delegateEffortText, sourceWords) {
    var lead = 'Lead: ' + (leadLabel || 'detecting…') + (leadEffort ? ', ' + leadEffort + ' effort' : '');
    var del = 'Delegate: ' + delegateLabel + (delegateEffortText ? ', ' + delegateEffortText + ' effort' : '') + (sourceWords ? ' (' + sourceWords + ')' : '');
    return lead + '. ' + del + '. Click to change.';
  }

  // How a request names its target: 'Sonnet · high', 'Sonnet', or (effort-only) 'high effort'.
  function requestTarget(request, labelFor) {
    if (request.effort_only) return request.effort ? request.effort + ' effort' : 'default effort';
    return withEffort((labelFor || defaultLabelFor)(request.model_id), request.effort);
  }

  // The decoration text for a lead-model request. null = nothing to decorate: applied / failed /
  // cancelled requests leave the chip on its own (CLI-reported) model, which is the truth.
  function requestDecoration(request, labelFor) {
    if (!request) return null;
    var transition = MODEL_PRESENTATION.requestTransitionPresentation(request, requestTarget(request, labelFor));
    if (!transition || transition.terminal || !transition.text) return null;
    return { state: transition.phase, text: transition.text, dim: transition.dim,
      cancellable: transition.cancellable, title: transition.title, targetLabel: transition.targetLabel };
  }

  // A toast for a request that CHANGED state (null = stay quiet). `detail` is the server's
  // user-facing sentence.
  // The short label of a gateway route id: the catalog route's chip label (it knows the connection
  // kind, e.g. 'Portkey · int-example'), else the bare short id — never a guessed 'Direct ·'.
  function leadRouteLabel(routeId, catalog) {
    var match = null;
    (catalog && Array.isArray(catalog.items) ? catalog.items : []).forEach(function(it) {
      (Array.isArray(it && it.routes) ? it.routes : []).forEach(function(r) {
        if (!match && String(r && r.provider_id) === String(routeId)) match = r;
      });
    });
    return match ? routeChipLabel(match) : shortProvider(routeId);
  }

  function requestToast(request, labelFor, catalog) {
    if (!request) return null;
    var label = requestTarget(request, labelFor);
    var route = request.route_id ? leadRouteLabel(request.route_id, catalog) : null;
    return MODEL_PRESENTATION.requestToastPresentation(request, label, agentLabel(request.agent), route);
  }

  // The POST body for a Lead apply (pure, so tests can drive it without a DOM). A routed row
  // names its gateway route; a current row is an effort-only change (no model_id, no route_id).
  // `hasLevels` = whether the row offers effort levels (a model with none and no draft omits effort).
  function leadApplyBody(row, scope, effort, hasLevels) {
    var routed = !!(row && row.data && row.data.lane === 'routed');
    var body = { scope: scope };
    if (!row.current) {
      body.model_id = routed ? row.data.model : row.data.value;
      if (routed) body.route_id = row.data.route_id;
    }
    if (row.current || effort || hasLevels) body.effort = effort;
    return body;
  }

  // Alias 'sonnet' or a concrete id vs the CLI-reported model id (loose: dates and brackets ignored).
  function modelMatches(currentModelId, value) {
    var cur = String(currentModelId || '').toLowerCase().replace(/\[[^\]]*\]$/, '').trim();
    var val = String(value || '').toLowerCase().trim();
    if (!cur || !val) return false;
    if (cur === val) return true;
    if (/^[a-z]+$/.test(val)) return cur === 'claude-' + val || cur.indexOf('claude-' + val + '-') === 0;
    return cur.replace(/-\d{8}$/, '') === val.replace(/-\d{8}$/, '');
  }

  // Public picker facades keep the browser host and legacy request state out of the pure presenter.
  function nativeModelChipDecoration(presentation, session, currentModelId, hasCtmRequest) {
    // A typed authority is attributed only by its own resolved fact; raw meta is LEGACY-only.
    presentation = presentation || {};
    var view = MODEL_PRESENTATION.nativeModelChipDecoration(presentation, host().modelStateOf(session), currentModelId, hasCtmRequest, session);
    if (view && presentation.typed !== true && !view.providerId && session && session.meta) view.providerId = session.meta.model_provider_id || session.meta.model_provider || null;
    return view;
  }

  function sessionModelChipView(sessionId, session, currentModelId, context) {
    var h = host();
    return MODEL_PRESENTATION.sessionModelChipView(leadPresentationForSession(sessionId, currentModelId), h.modelStateOf(session),
      currentModelId, hasActiveRequest(sessionId), context, session);
  }

  // `modelContext` = the captured owner-scoped context whose request cache to read; omitted = capture the
  // current one (Claude / Codex only — a read-only native agent has no CTM request).
  function leadPresentationForSession(sessionId, observedModelId, modelContext) {
    var h = modelContext ? modelContext.host : host();
    var session = h.session(sessionId);
    modelContext = modelContext || captureModelContext(sessionId, null, h);
    var requestCache = modelContext ? modelContextCache(modelContext, 'leadRequest') : null;
    // The session itself carries the typed authority (top-level, or the desktop meta fallback).
    return leadPresentation(observedModelId, requestCache ? requestCache.request : null, h.modelStateOf(session), session);
  }

  // The Lead tab's footer. '<n> native · <m> via gateway' (+ hidden reason), or, when the
  // catalog could not be read, '<n> native · gateway models unavailable (<error>)'. While
  // the shared catalog walk is still in flight, '<n> native · loading gateway models…'.
  // An opts.errorCode MEMDA_QUERY_SERVICE_* (backoff or failed trial) names a brain-read outage (Memda
  // is up, its reader is down) instead of the misleading "gateway models unavailable".
  // `nativeCount` counts the rows the picker actually drew (the CLI-default row included).
  function leadFooter(nativeCount, routed, gatewayError, opts) {
    if (gatewayError === null) return nativeCount + ' native · ' + routed.shown + ' via gateway'
      + (routed.hidden > 0 ? ' · ' + hiddenSummary(routed.hiddenByReason, routed.agent) : '');
    if (opts && opts.pending) return nativeCount + ' native · loading gateway models…';
    if (opts && /^MEMDA_QUERY_SERVICE_/.test(String(opts.errorCode || ''))) return nativeCount + ' native · Memda brain reads unavailable — recovering';
    return nativeCount + ' native · gateway models unavailable' + (gatewayError ? ' (' + gatewayError + ')' : '');
  }

  // action_state 'owner_not_ready' = the session is still STARTING (no owner yet), not
  // "changed". One sentence, shared by the Lead footer and the Apply refusal.
  var LEAD_OWNER_NOT_READY_NOTE = 'This session is still starting — press Refresh in a moment to switch models.';

  function leadOwnerNotReady(options) {
    return !!(options && options.action_state === 'owner_not_ready');
  }

  function leadFooterWithOwnerNote(footer, options) {
    if (!leadOwnerNotReady(options)) return footer;
    return footer ? footer + ' · ' + LEAD_OWNER_NOT_READY_NOTE : LEAD_OWNER_NOT_READY_NOTE;
  }

  function leadApplyRefusalMessage(options, guidance) {
    return leadOwnerNotReady(options) ? LEAD_OWNER_NOT_READY_NOTE : guidance;
  }

  // ---------- OpenCode ----------
  // The CLI reports HOW this tab may switch (a per-launch verdict from the installed binary) on the
  // options body's `opencode` block. The copy below is the ONE statement of each mode, so the footer, the
  // read-only row reason and the disabled action's title can never drift apart.
  var OPENCODE_FOOTER = {
    fresh_relaunch: 'Restarts OpenCode on the new model. Nothing has been sent yet, so nothing is lost.',
    resume_relaunch: 'Restarts OpenCode on the new model and continues this conversation.',
    version_unknown: 'CTM could not read this OpenCode version, so switching is off.',
  };
  var OPENCODE_EMPTY_MESSAGE = 'This CLI offers no models to switch to';

  // The options body's `opencode` block, normalised. A missing/malformed block is the CONSERVATIVE
  // verdict (read-only, version unknown) — never a clickable switch on an unproven capability.
  function opencodeModeOf(options) {
    var raw = options && options.opencode;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { line: null, switch_mode: 'read_only', reason: 'opencode_version_unknown' };
    }
    var mode = String(raw.switch_mode || '');
    if (mode !== 'fresh_relaunch' && mode !== 'resume_relaunch' && mode !== 'read_only') mode = 'read_only';
    return {
      line: raw.line === 'v1' || raw.line === 'v2' ? raw.line : null,
      switch_mode: mode,
      reason: String(raw.reason || ''),
      process_generation: raw.process_generation,
    };
  }

  function opencodeFooter(mode) {
    mode = mode || {};
    if (mode.switch_mode === 'fresh_relaunch') return OPENCODE_FOOTER.fresh_relaunch;
    if (mode.switch_mode === 'resume_relaunch') return OPENCODE_FOOTER.resume_relaunch;
    return OPENCODE_FOOTER.version_unknown;
  }

  // The session's current model in the catalog's `provider/model` spelling: OpenCode observations keep
  // the bare model id and its provider apart (`glm-5.3-flash` + `zai-coding-plan`), rows do not.
  function opencodeQualifiedModel(h, session) {
    var id = String(h.currentModelOf(session) || '');
    if (!id || id.indexOf('/') >= 0) return id;
    var provider = typeof h.modelProviderOf === 'function' ? String(h.modelProviderOf(session) || '') : '';
    return provider ? provider + '/' + id : id;
  }

  // The CLI's own `models` listing failed: there is no gateway involved, so the sentence names OpenCode.
  function opencodeListErrorFooter(message) {
    return 'OpenCode could not list its models (' + String(message || '') + ')';
  }

  // Every switching mode offers the SAME in-place action: a fresh tab and a prompted v1 tab both
  // relaunch on the picked model, so the label is the shared default.
  function opencodeActionLabel(mode) {
    mode = mode || {};
    if (mode.switch_mode === 'read_only') return 'Switch model';
    return 'Use for this session';
  }

  // A catalog row's information line: OpenCode 1.x has no `--variant` on the TUI argv, so its
  // variants are read-only TEXT — never an effort picker.
  function opencodeRowSublabel(row) {
    var variants = row && Array.isArray(row.variants) ? row.variants.filter(Boolean) : [];
    if (variants.length) return 'variants: ' + variants.join(', ');
    return row && row.sublabel && row.sublabel !== row.label ? String(row.sublabel) : '';
  }

  // The maker badge: OpenCode rows name their own PROVIDER (`moonshotai`), never a vendor whose
  // CLI this is not.
  function opencodeMaker(row) {
    return String((row && row.provider) || '') || 'opencode';
  }

  // Lead tab rows: the CLI's own default first, then what this CLI can switch to
  // natively, then the gateway (routed) models under 'Via gateway · <maker>'. `extra` =
  // { catalog, catalogError, servableAgents, labelFor, authority }; absent = no routed groups
  // (old callers). `extra.authority` is the session/card the typed owner arrived on, so a
  // row is never badged Current from a rejected legacy ledger.
  function buildLeadRows(options, currentModelId, request, modelState, extra) {
    options = options || {};
    var agent = options.agent;
    var opencode = agent === 'opencode', dsh = agent === 'dsh';
    var rows = options.rows || [];
    var maker = agent === 'codex' ? 'OpenAI' : agent === 'dsh' ? 'DeepSeek' : 'Anthropic';
    var labelFor = (extra && extra.labelFor) || defaultLabelFor;
    // OpenCode rows carry their provider and their variant list; every other agent's rows are the
    // CLI's own aliases/ids, described by the shared rules below.
    var sublabelOf = function(r) {
      return opencode ? opencodeRowSublabel(r) : (r.sublabel && r.sublabel !== r.label ? r.sublabel : '');
    };
    var presentation = leadPresentation(currentModelId, request, modelState, (extra && extra.authority) || null);

    var rowCurrent = function(r) {
      return !options.lead_route && !!(modelMatches(presentation.modelId, r.value) // Under a lead route only leadRoutedBadges decides Current
        || (presentation.state !== 'last-used' && presentation.selectedValue && modelMatches(presentation.selectedValue, r.value)));
    };
    var rowPrevious = function(r, current) {
      var previousModel = presentation.state === 'last-used' && presentation.selectedValue
        ? presentation.selectedValue : presentation.lastUsedValue || presentation.observedModelId || currentModelId;
      return (presentation.state === 'awaiting_turn' || presentation.state === 'selected-awaiting-turn' || presentation.state === 'last-used')
        && !current && modelMatches(previousModel, r.value);
    };
    var kindBadge = function(r) {
      if (r.kind === 'alias') return { text: 'Alias', tone: 'kind' };
      return r.kind === 'gateway' ? { text: String(r.sublabel || r.route_id || 'gateway'), tone: 'gateway' } : { text: opencode ? opencodeMaker(r) : maker, tone: 'maker' }; // A dsh gateway row's badge names the ROUTE it rides
    };
    var currentBadge = function() {
      return (presentation.state === 'awaiting_turn' || presentation.state === 'selected-awaiting-turn')
        ? { text: 'Selected', tone: 'ok', title: 'Selected for this session; verifying on the next completed turn' }
        : { text: 'Current', tone: 'ok' };
    };

    // Group 1 = the CLI's configured default, exactly once. It is the matching options row
    // when one exists (removed from its kind group), else a synthesized row.
    var cliDefault = options.cli_default;
    var defaultIndex = -1;
    if (cliDefault && cliDefault.value != null) {
      var dv = String(cliDefault.value);
      for (var i = 0; i < rows.length; i++) { if (String(rows[i].value) === dv) { defaultIndex = i; break; } }
      if (defaultIndex < 0) for (var j = 0; j < rows.length; j++) { if (modelMatches(dv, rows[j].value)) { defaultIndex = j; break; } }
    }
    var groups = [];
    if (defaultIndex >= 0 || (cliDefault && cliDefault.value != null)) {
      var dr = defaultIndex >= 0 ? rows[defaultIndex] : { value: String(cliDefault.value), label: labelFor(cliDefault.value), kind: /^[a-z]+$/.test(String(cliDefault.value)) ? 'alias' : 'model' };
      var dCurrent = rowCurrent(dr);
      var dBadges = [kindBadge(dr), { text: agent === 'codex' ? 'Codex default' : 'Claude Code default', tone: 'ok' }];
      if (dCurrent) dBadges.push(currentBadge());
      if (rowPrevious(dr, dCurrent)) dBadges.push({ text: 'Previous', tone: 'kind' });
      groups.push({ id: 'cli-default', label: agent === 'codex' ? 'Codex default' : 'Claude Code default', rows: [{
        key: 'l:' + dr.value,
        label: dr.label || dr.value,
        sublabel: sublabelOf(dr),
        badges: dBadges,
        current: dCurrent,
        search: [dr.label, dr.value, dr.sublabel].filter(Boolean).join(' '),
        data: { value: dr.value, label: dr.label || dr.value, kind: dr.kind },
      }] });
    }

    var byKind = { alias: [], model: [], gateway: [] };
    rows.forEach(function(r, idx) {
      if (idx === defaultIndex) return; // the CLI default is its own row, never repeated
      var current = rowCurrent(r);
      var badges = [kindBadge(r)];
      if (current) badges.push(currentBadge());
      if (rowPrevious(r, current)) badges.push({ text: 'Previous', tone: 'kind' });
      (byKind[r.kind === 'alias' ? 'alias' : (r.kind === 'gateway' ? 'gateway' : 'model')]).push({
        key: 'l:' + r.value,
        label: r.label || r.value,
        sublabel: sublabelOf(r),
        badges: badges,
        current: current,
        search: [r.label, r.value, r.sublabel].concat(opencode && Array.isArray(r.variants) ? r.variants : []).filter(Boolean).join(' '),
        data: r.kind === 'gateway' ? { lane: 'routed', value: r.value, model: r.value, route_id: r.route_id, display: r.label || r.value, route_count: 1, routes: [] } : { value: r.value, label: r.label || r.value, kind: r.kind, provider: r.provider || '' }, // A dsh gateway row is an ordinary ROUTED row — leadApplyBody sends model_id + route_id
      });
    });
    if (byKind.alias.length) groups.push({ id: 'aliases', label: 'Claude Code aliases', rows: byKind.alias });
    if (byKind.model.length) groups.push({ id: 'models', label: opencode ? 'OpenCode models' : (dsh ? 'This route' : (agent === 'codex' ? 'Codex models' : 'Anthropic models')), rows: byKind.model }); byKind.gateway.forEach(function(row) { var g = groups.filter(function(x) { return x.id === 'g:' + row.data.route_id; })[0]; if (!g) { g = { id: 'g:' + row.data.route_id, label: 'Via gateway · ' + (row.sublabel || row.data.route_id), rows: [] }; groups.push(g); } g.rows.push(row); });

    var nativeCount = (groups.length && groups[0].id === 'cli-default' ? 1 : 0) + byKind.alias.length + byKind.model.length;
    // An OpenCode lead runs the SAME routed block below as Claude/Codex (`groups` holds only its native rows yet). Its footer stays OpenCode's verdict; a
    // failed CLI listing unselects the NATIVE rows only, so any routed row stays clickable.
    var opencodeListError = opencode ? String(options.list_error || '') : '';
    if (opencodeListError) markRowsDisabled({ groups: groups }, opencodeListError);
    var opencodeFooterText = opencode ? (opencodeListError ? opencodeListErrorFooter(opencodeListError) : opencodeFooter(opencodeModeOf(options))) : '';
    if (extra && extra.catalog && !dsh) { // A dsh tab's rows ARE the options body (routes + the live child's own models) — never the Claude catalog groups
      // A route whose id this CLI runs natively is never a routed
      // Lead row, but an item's OTHER routes still are — one item may hold a `claude-opus-5-5`
      // Anthropic-key route and `anthropic.claude-opus-5-5` Bedrock / Vertex routes.
      var nativeValues = {};
      rows.forEach(function(r) { nativeValues[String(r.value)] = true; });
      var routeAllowed = function(item, route) {
        var id = String((route && route.model_id) || item.model_id || '');
        if (agent === 'claude') return !(CLAUDE_ALIASES.indexOf(id) >= 0 || /^claude-/i.test(id));
        return !nativeValues[id];
      };
      // The row describes the route the session is RUNNING on, so the
      // session's own lead_route rides as the effective pref and pinnedRouteFor picks it — never
      // the catalog's preferred route when the two differ.
      var leadRoute = options.lead_route;
      var built = buildRoutedGroups({
        agent: agent, catalog: extra.catalog, servableAgents: extra.servableAgents,
        prefs: leadRoute && leadRoute.route_id
          ? { effective: { lane: 'routed', route_id: String(leadRoute.route_id), model: String(leadRoute.model || '') } }
          : {},
        groupLabel: function(label) { return 'Via gateway · ' + label; },
        routeAllowed: routeAllowed,
        makeRow: function(item, route, routed) {
          var contextWindow = routed.context_window;   // The catalog's own window for both agents; `routed` is shared, never mutated
          var data = {
            lane: 'routed', value: routed.model, model: routed.model, route_id: routed.route_id,
            identity_id: routed.identity_id, display: routed.display, routes: routed.routes,
            route_count: routed.route_count, context_window: contextWindow,
            chat_translate: routed.chat_translate, route_meta: routed.route_meta,
          };
          var badges = leadRoutedBadges(item, route, data, options, presentation);
          // The verdict is per (route, model) pair,
          // so only the route this row is for decides; a closed pair or an older Memda (no fields)
          // leaves the row exactly as today (no `disabled`, no sublabel).
          var circuit = leadRouteCircuit(route);
          return {
            key: 'g:' + routed.route_id + '|' + routed.model,
            label: routed.display,
            badges: badges,
            current: badges.some(function(b) { return b.text === 'Current'; }),
            search: [routed.display, routed.model, item.provider_name, route.provider_name].filter(Boolean).join(' '),
            disabled: circuit && circuit.blocking ? { reason: circuit.text } : undefined,
            sublabel: circuit ? circuit.text : '',
            data: data,
          };
        },
      });
      built.agent = agent;
      built.groups.forEach(function(g) { groups.push(g); });
      return { groups: groups, footer: opencode ? opencodeFooterText : leadFooterWithOwnerNote(leadFooter(nativeCount, built, null), options), emptyMessage: opencode ? OPENCODE_EMPTY_MESSAGE : 'This CLI offers no models to switch to', noMatchMessage: 'No matching models' };
    }
    // No catalog object: say so, naming the error when the loader knew it. While the
    // shared walk is still in flight the footer says so instead of declaring a failure.
    var gatewayError = (extra && extra.catalogError) || options.catalog_error || '';
    var gatewayErrorCode = (extra && extra.catalogErrorCode) || options.catalog_error_code || '';
    var missing = { shown: dsh ? byKind.gateway.length : 0, hidden: 0, hiddenByReason: {}, agent: agent };
    var pending = !!(extra && extra.catalogPending);
    return { groups: groups, footer: opencode ? opencodeFooterText : leadFooterWithOwnerNote(leadFooter(nativeCount, missing, dsh ? null : gatewayError, { pending: pending, errorCode: gatewayErrorCode }), options), emptyMessage: opencode ? OPENCODE_EMPTY_MESSAGE : 'This CLI offers no models to switch to', noMatchMessage: 'No matching models' };
  }

  // Split: hand the delegate-rows module this file's own rules ONCE — it reads each one at call
  // time, so no rule is stated twice (see public/js/session-model-picker-delegate-rows.js).
  if (DELEGATE_ROWS && DELEGATE_ROWS.configure) {
    DELEGATE_ROWS.configure({
      makerOrder: MAKER_ORDER,
      inheritLeadLane: INHERIT_LEAD_LANE,
      inheritLeadLabel: INHERIT_LEAD_LABEL,
      sameDelegatePick: sameDelegatePick,
      statusBadges: statusBadges,
      routeChip: routeChip,
      agentLabel: agentLabel,
      defaultLabelFor: defaultLabelFor,
      leadWireAgent: leadWireAgent,
      hiddenReasonFor: hiddenReasonFor,
      hiddenSummary: hiddenSummary,
    });
  }

  function requireDelegateRows() {
    if (!DELEGATE_ROWS) {
      throw new Error('CtmSessionModelPickerDelegateRows is not loaded: public/js/session-model-picker-delegate-rows.js must load before session-model-picker.js');
    }
    return DELEGATE_ROWS;
  }

  // The two builders this file still calls (the Lead tab's "Via gateway" groups and the Delegate
  // tab's rows), each one indirection away from the module that owns them, so every call site — and
  // the test exports below — keeps its name.
  function buildRoutedGroups(input) { return requireDelegateRows().buildRoutedGroups(input); }
  function buildDelegateRows(input) { return requireDelegateRows().buildDelegateRows(input); }

  // The Delegate detail pane as data: lane, route, the precedence ladder with the winning
  // rung, and the route pane + Now/After-apply lines. `view` is the tab's
  // per-open state: { draftEffort, routePane, catalogItems }.
  function delegateDetailModel(row, prefs, agent, labelFor, view) {
    var effective = prefs && prefs.effective ? prefs.effective : null;
    var ladder = prefs && Array.isArray(prefs.ladder) ? prefs.ladder : [];
    var viewState = view || {};
    var data = row && row.data ? row.data : null;
    var lane = data ? data.lane : (effective ? effective.lane : '');
    var laneText = lane === 'routed' ? 'Routed worker (own CTM tab via Memda route)'
      : (lane === 'inherit' ? 'Same as lead (native subagent)'
        : (lane === INHERIT_LEAD_LANE ? INHERIT_LEAD_LABEL + ' (this tab’s own route and model — nothing stored)'
          : (lane === 'native' ? 'Native subagent (inside this ' + agentLabel(agent) + ' session)' : 'Unknown')));
    var winner = effective ? effective.source : '';
    var rungs = RUNG_ORDER.map(function(rung) {
      var entry = ladder.filter(function(r) { return r.rung === rung; })[0];
      var value = entry && entry.value ? entry.value : null;
      return {
        rung: rung,
        label: SOURCE_LABEL[rung],
        value: value ? withEffort(delegateDisplay(value, labelFor), delegateEffort(value)) : '(none)',
        winning: rung === winner && !!value,
      };
    });
    var pane = null;
    if (viewState.routePane && viewState.routePane.key === (row && row.key) && data && data.lane === 'routed') {
      pane = routePaneModel(data, viewState.routePane, agent);
    }
    // The saved selection, the draft preview, the native/external statements and the
    // note are pure rules owned by the shared presenter; this pane supplies the row, the pref, the
    // view options and its own words.
    var summary = delegationPresentation.delegateDetailSummary({
      row: row, prefs: prefs, agent: agent, labelFor: labelFor, view: viewState,
    });
    return {
      eyebrow: 'DELEGATE · this session',
      title: data ? (data.display || data.model || 'Same as lead') : (effective ? delegateDisplay(effective, labelFor) : 'Pick a delegate model'),
      lane: laneText,
      route: lane === 'routed' ? (data && data.route_id ? data.route_id : (effective && effective.route_id) || 'auto') : '—',
      now: summary.now,
      nowGone: summary.nowGone,
      subagents: summary.subagents,
      afterApply: summary.afterApply,
      routes: pane,
      ladder: rungs,
      note: summary.note,
    };
  }

  function leadNote(agent) {
    if (agent === 'claude' || agent === 'dsh') return agent === 'dsh' ? 'Same DeepSeek Harness session: a model on this route switches in place; another route restarts the harness and resumes this conversation.' : 'Same Claude session: your history continues here, and the next completed turn confirms this model.';
    return 'History moves only after source and target compatibility is verified. A native fork uses a new provider thread; the next completed root turn confirms the target.';
  }

  function leadErrorMessage(status, body) {
    return MODEL_PRESENTATION.leadErrorMessage(status, body);
  }

  // ---------- runtime ----------
  var _hostOverride = null;
  var _hostConfigVersion = 0;
  var _privateModelLifetime = null;
  var _requestCacheGeneration = 0; // bumped by resetRequestCache: an older in-flight request read never lands

  // A local write of a context's lead-model request (WS frame, POST answer, cancel answer). The version
  // bump protects the cache from an older in-flight GET that resolves after this newer write.
  function cacheRequest(cache, request) {
    cache.request = request || null;
    cache.version = (cache.version || 0) + 1;
    cache.loaded = 'done';
  }

  // A new server connection: every owner-scoped request cache (and its toast de-dup key) starts over, and
  // any request read still in flight is invalidated by the generation bump.
  function resetRequestCache() {
    _requestCacheGeneration += 1;
    var life = privateModelLifetime();
    if (!life) return;
    life.active().forEach(function(context) {
      var cache = modelContextCache(context, 'leadRequest');
      if (cache) {
        cache.request = null;
        cache.version = (cache.version || 0) + 1;
        delete cache.loaded;
      }
      var toastCache = modelContextCache(context, 'requestToast');
      if (toastCache) delete toastCache.key;
    });
  }

  // The last coding catalog this context loaded ({items, providers}) — the Lead detail's Provider note
  // and the routed request toast use it to name a gateway route; null = unknown. The
  // lifetime read coordinator's catalog entry is the one writer of the accepted catalog, so this
  // reads that entry directly.
  function leadCatalogOf(context) {
    var entry = context ? modelContextCache(context, 'catalog') : null;
    return entry && entry.value ? entry.value : null;
  }

  // Invalidate BOTH per-owner reads of every captured owner — the small native options GET
  // and the routed catalog walk — including their pending operation ownership and per-view failure
  // marks. The 'model-registry' / 'models' / 'providers' data-changed broadcast calls this, and so
  // does an explicit Refresh; the next applicable read is then a genuinely new read.
  function invalidateCatalog() {
    var life = privateModelLifetime();
    if (life && life.reads) life.reads.bump();
  }

  // Which coding agents a provider row can serve as a delegate worker, from its upstream_apis (the
  // same rule as packages/agent/llm/worker-route.js servableAgents and the Models tab's
  // _delegatedWorkerServableAgents; tests/memda-session-model-catalog.test.js pins the two together).
  // A row without the field serves both.
  function servableAgents(provider) {
    var apis = provider && Array.isArray(provider.upstream_apis) ? provider.upstream_apis : null;
    if (!apis) return ['claude', 'codex'];
    var out = [];
    if (apis.indexOf('anthropic-messages') >= 0 || apis.indexOf('openai-chat') >= 0) out.push('claude');
    if (apis.indexOf('openai-responses') >= 0 || apis.indexOf('openai-chat') >= 0) out.push('codex');
    return out;
  }

  // The ONE
  // Lead+Delegate wire mapping. A routed lead or worker for an OpenCode lead runs on the claude-code
  // harness, so servability, the translate caveat and the "not for <agent>" words are asked of
  // `claude`. Mirrored by lib/lead-wire-agent.js (server) and pinned equal by a test — no other
  // `agent === 'opencode'` branch may decide which routes exist.
  function leadWireAgent(agent) { return agent === 'opencode' ? 'claude' : agent; }

  // The phone (public/m/app.js) has none of the desktop globals: it calls configureHost() once with
  // its own session lookup, transport (cookie auth + passkey step-up), toast and catalog loader, and
  // every builder, request and action below then runs unchanged.
  function privateModelLifetime() {
    if (!_privateModelLifetime && root.CtmPrivateModelLifetime &&
        typeof root.CtmPrivateModelLifetime.createPrivateModelLifetime === 'function') {
      _privateModelLifetime = root.CtmPrivateModelLifetime.createPrivateModelLifetime({
        getHost: host,
        getAccess: function() { return root.CTMRootPrivateAccess || null; },
        getHostVersion: function() { return _hostConfigVersion; },
        getFetch: function() { return typeof root.fetch === 'function' ? root.fetch.bind(root) : null; },
        // The ONLY owner descriptor source — the settled shared presenter's own four-tuple.
        // No raw model id, `model_state` or generic terminal generation is ever consulted here.
        getModelAuthority: function(subject) { return MODEL_PRESENTATION.modelAuthority(subject); },
      });
    }
    return _privateModelLifetime;
  }

  function configureHost(overrides) {
    _hostOverride = overrides || null;
    _hostConfigVersion += 1;
    if (_privateModelLifetime) _privateModelLifetime.configurationChanged();
  }

  function host() {
    var g = root;
    var base = {
      state: typeof state !== 'undefined' ? state : (g.state || null),
      privateAccess: g.CTMRootPrivateAccess || null,
      labelFor: function(id) {
        var fn = typeof getShortModelName === 'function' ? getShortModelName : g.getShortModelName;
        var out = typeof fn === 'function' ? fn(id) : '';
        return out || defaultLabelFor(id);
      },
      toast: function(message, opts) {
        var fn = typeof toast === 'function' ? toast : g.toast;
        if (typeof fn === 'function') fn(message, opts);
      },
      fetchAllModelPages: typeof fetchAllModelPages === 'function' ? fetchAllModelPages : g.fetchAllModelPages,
      servableAgents: typeof _delegatedWorkerServableAgents === 'function' ? _delegatedWorkerServableAgents : (g._delegatedWorkerServableAgents || servableAgents),
      agentOf: function(s) {
        var fn = typeof _clientAgentTypeForSession === 'function' ? _clientAgentTypeForSession : g._clientAgentTypeForSession;
        return typeof fn === 'function' ? fn(s) : '';
      },
      repopulate: function(id) {
        var fn = typeof populateModelSwitcher === 'function' ? populateModelSwitcher : g.populateModelSwitcher;
        if (typeof fn === 'function') fn(id);
      },
      session: function(id) { return base.state && base.state.sessions && base.state.sessions.get ? base.state.sessions.get(id) : null; },
      leadEffortOf: function(s) { return s && s.meta && s.meta.model_effort ? String(s.meta.model_effort) : ''; },
      currentModelOf: function(s) { return s ? String((s.meta && s.meta.model_id) || s._lastKnownModelId || '') : ''; },
      modelSourceOf: function(s) { return s && s.meta && s.meta.model_source ? String(s.meta.model_source) : ''; },
      modelProviderOf: function(s) { return s && s.meta && s.meta.model_provider ? String(s.meta.model_provider) : ''; },
      modelStateOf: function(s) { return s && ((s.meta && s.meta.model_state) || s.model_state || s.modelState) || null; },
      isOnScreen: function(id) { return !!base.state && (base.state.activeTab === id || !!base.state.splitRoot); },
      request: null, // (method, path, body) -> Promise<{ ok, status, body }>; null = this page's token fetch
    };
    if (_hostOverride) Object.keys(_hostOverride).forEach(function(k) { if (_hostOverride[k] != null) base[k] = _hostOverride[k]; });
    return base;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // The trailing `policy` ({ beforeSend }) is additive; an omitted policy is the old request.
  function api(method, path, body, context, view, viewToken, policy) {
    var life = privateModelLifetime();
    return context && life ? life.request(context, method, path, body, view, viewToken, policy)
      : Promise.resolve({ ok: false, status: 0, body: { code: 'private_state_paused' }, privatePaused: true });
  }

  function captureModelContext(sessionId, agent, h) {
    var life = privateModelLifetime();
    return life ? life.capture(sessionId, agent, h || host()) : null;
  }

  function modelContextCurrent(context) {
    var life = privateModelLifetime();
    return !!life && life.current(context);
  }

  function modelContextCache(context, name) {
    var life = privateModelLifetime();
    return life ? life.cache(context, name) : null;
  }

  function modelPausedResult() {
    return { ok: false, message: 'Private model access is paused.' };
  }

  function modelPausedRows(title) {
    return { groups: [], footer: '', error: { title: title || 'Private model access paused', detail: 'Private model access is no longer current.' } };
  }

  function sessionOf(sessionId) { return host().session(sessionId); }

  function agentOfSession(sessionId) {
    var h = host();
    var s = sessionOf(sessionId);
    var agent = s ? h.agentOf(s) : '';
    return AGENT_LABEL[agent] ? agent : '';
  }

  function currentModelOf(sessionId) { return host().currentModelOf(sessionOf(sessionId)); }

  // The ONE place a `created` frame's typed native-model facts reach session meta. An omitted key
  // keeps what the row already holds (a sessions-list frame can build it first), an explicit null clears it,
  // and any key outside the whitelist stays out.
  var CREATED_MODEL_FIELDS = ['model_id', 'model_provider', 'model_state', 'model_source', 'model_selected',
    'model_observed_at', 'model_last_turn', 'model_effort',
    // The canonical owner / observation health / switch receipt, with OWN-property semantics
    // (`hasOwn` below): a present null is an authoritative clear, an inherited property is never read.
    'model_owner', 'model_observation_health', 'model_switch_event'];
  function applyCreatedModelFields(session, frame) {
    if (!session || !frame) return null;
    var meta = session.meta || (session.meta = {});
    for (var i = 0; i < CREATED_MODEL_FIELDS.length; i++) {
      var key = CREATED_MODEL_FIELDS[i];
      if (Object.hasOwn(frame, key)) meta[key] = frame[key];
    }
    return meta;
  }

  // ----- delegate segment state -----
  function delegateUrl(sessionId, agent) {
    return '/api/models/delegate-prefs?ctm_session_id=' + encodeURIComponent(sessionId) + '&agent=' + encodeURIComponent(agent);
  }

  function loadDelegate(sessionId, agent, context, view, viewToken) {
    context = context || captureModelContext(sessionId, agent);
    if (!context || !modelContextCurrent(context)) return Promise.resolve(modelPausedResult());
    var cache = modelContextCache(context, 'delegate');
    var entry = cache && (cache[sessionId] || (cache[sessionId] = { status: 'idle' }));
    if (!entry) return Promise.resolve(modelPausedResult());
    if (entry.inflight) return entry.inflight;
    entry.status = entry.effective ? 'ok' : 'loading';
    var operation;
    operation = api('GET', delegateUrl(sessionId, agent), undefined, context, view, viewToken).then(function(res) {
      if (!modelContextCurrent(context) || (view && !privateModelLifetime().viewCurrent(view, viewToken)) || res.privatePaused) return modelPausedResult();
      if (!res.ok || !res.body || !res.body.effective) throw new Error((res.body && (res.body.message || res.body.error)) || ('HTTP ' + res.status));
      entry.status = 'ok';
      entry.effective = res.body.effective;
      entry.ladder = res.body.ladder || [];
      entry.at = Date.now();
      entry.failedAt = 0;
      return entry;
    }).catch(function(err) {
      if (!modelContextCurrent(context) || (view && !privateModelLifetime().viewCurrent(view, viewToken))) return modelPausedResult();
      entry.status = entry.effective ? 'ok' : 'error';
      entry.error = String(err && err.message || err);
      entry.failedAt = Date.now();
      return entry;
    }).then(function(result) {
      if (!modelContextCurrent(context)) return modelPausedResult();
      if (entry.inflight === operation) entry.inflight = null;
      if ((view && !privateModelLifetime().viewCurrent(view, viewToken)) || (result && result.privatePaused)) return modelPausedResult();
      context.host.repopulate(sessionId);
      return result;
    });
    entry.inflight = operation;
    return operation;
  }

  function ensureDelegate(sessionId, agent, context) {
    var cache = modelContextCache(context, 'delegate');
    var entry = cache && cache[sessionId];
    if (entry && entry.inflight) return;
    var now = Date.now();
    if (entry && entry.at && now - entry.at < DELEGATE_TTL_MS) return;
    if (entry && entry.failedAt && now - entry.failedAt < DELEGATE_RETRY_MS) return;
    loadDelegate(sessionId, agent, context);
  }

  // Another page (or this one) wrote a delegate pref (WS `delegate-pref-changed`): every cached answer is
  // now stale. Mark them all so the next ensureDelegate re-reads, and re-read at once the sessions
  // whose chip is on screen. A read already in flight may predate the write, so it is followed by one more.
  function delegatePrefsChanged() {
    var life = privateModelLifetime();
    if (!life) return;
    life.active().forEach(function(context) {
      var cache = modelContextCache(context, 'delegate');
      var entry = cache && cache[context.sessionId];
      if (!entry) return;
      entry.at = 0;
      entry.failedAt = 0;
      if (!context.host.isOnScreen(context.sessionId)) return;
      if (entry.inflight) entry.inflight.then(function() {
        if (modelContextCurrent(context)) loadDelegate(context.sessionId, context.agent, context);
      });
      else loadDelegate(context.sessionId, context.agent, context);
    });
  }

  function refreshDelegate(sessionId, context, view, viewToken) {
    context = context || captureModelContext(sessionId);
    if (!context || !modelContextCurrent(context) || (view && !privateModelLifetime().viewCurrent(view, viewToken))) return Promise.resolve(modelPausedResult());
    return loadDelegate(sessionId, context.agent, context, view, viewToken);
  }

  // ----- machines registry -----
  // A session that lives on a registered BOX is tagged with `machine` / `machineName` on its row
  // (lib/remote-machine-catalog.js). For those the Delegate pane states whether the box can reach the
  // route its own pick names, in the Machines page's words. The verdict comes from the hub's
  // /api/machines payload (each row carries the box's own `models.delegate` reach verdicts); it is
  // read at most once per MACHINES_TTL_MS, never for a row without a `machine` tag.
  var MACHINES_TTL_MS = 60 * 1000;
  var _machinesRegistry = { at: 0, rows: null, inflight: null };

  function machinesRegistryCached() {
    return _machinesRegistry.rows && (Date.now() - _machinesRegistry.at) < MACHINES_TTL_MS
      ? _machinesRegistry.rows : null;
  }

  function resetMachinesRegistryCache() {
    _machinesRegistry = { at: 0, rows: null, inflight: null };
  }

  function loadMachinesRegistry(context) {
    if (_machinesRegistry.inflight) return _machinesRegistry.inflight;
    // One ATTEMPT per TTL, success or not: a read that failed is not retried on every render.
    if (_machinesRegistry.at && (Date.now() - _machinesRegistry.at) < MACHINES_TTL_MS) {
      return Promise.resolve(_machinesRegistry.rows);
    }
    var operation = api('GET', '/api/machines', undefined, context).then(function(res) {
      var rows = null;
      if (res && res.ok && res.body) {
        rows = res.body.data && Array.isArray(res.body.data.machines) ? res.body.data.machines
          : (Array.isArray(res.body.machines) ? res.body.machines : null);
      }
      _machinesRegistry.at = Date.now();
      if (rows) _machinesRegistry.rows = rows;
      return rows;
    }, function() {
      // expected: best-effort registry read — a failure just means the pane says nothing
      _machinesRegistry.at = Date.now();
      return null;
    });
    var settled = operation.then(function(rows) {
      if (_machinesRegistry.inflight === settled) _machinesRegistry.inflight = null;
      return rows;
    });
    _machinesRegistry.inflight = settled;
    return settled;
  }

  /** The box tag of a session: a client session object keeps it in `meta` (core/session-commands.js sessionMachineFacts), a list row at the top level. */
  function machineTagOf(session, row) {
    var source = [session && session.meta, session, row].filter(function(c) { return c && c.machine; })[0] || null;
    if (!source) return null;
    var id = String(source.machine || '');
    return id ? { id: id, name: String(source.machineName || '') } : null;
  }

  /**
   * The Machines page's own sentence(s) for a box whose /delegate pick names a route IT cannot reach,
   * gated on THIS pane's agent. '' / a missing models block / a reachable route ⇒ [] (no
   * bytes). The presenter is the page's own: `machinesPageModelsDelegateWarnings` on the desktop
   * (js/app/machines-page.js), `CtmPhoneMachines.modelsDelegateWarnings` on the phone
   * (m/machines.js, PHONE = DESKTOP PARITY). When neither is present the pane renders nothing
   * rather than its own copy.
   */
  function machineReachWarnings(machineRow, agent) {
    if (!machineRow) return [];
    var models = machineRow.models && typeof machineRow.models === 'object' ? machineRow.models : null;
    var entries = models && Array.isArray(models.delegate) ? models.delegate : [];
    var wanted = String(agent || '');
    // This pane speaks for ONE agent: a box that also delegates for another agent never shows that
    // agent's news here. An entry with no agent is not agent-specific and is kept for every pane.
    var mine = entries.filter(function(entry) {
      if (!entry) return false;
      var entryAgent = entry.agent == null ? '' : String(entry.agent);
      return !entryAgent || !wanted || entryAgent === wanted;
    });
    var unreachable = mine.some(function(entry) {
      var reach = String((entry && entry.reach) || '');
      return reach === 'unreachable' || reach === 'no_server';
    });
    if (!unreachable) return [];
    var phone = root.CtmPhoneMachines;
    var warn = root.machinesPageModelsDelegateWarnings
      || (phone && typeof phone.modelsDelegateWarnings === 'function' ? phone.modelsDelegateWarnings : null);
    if (typeof warn !== 'function') return [];
    // Hand the page's presenter the SAME row narrowed to this agent's entries, so its one copy words
    // exactly this pane's picks and nothing is re-worded here.
    var scoped = mine.length === entries.length ? machineRow
      : Object.assign({}, machineRow, { models: Object.assign({}, models, { delegate: mine }) });
    var sentences = warn(scoped);
    return Array.isArray(sentences) ? sentences.filter(function(text) { return typeof text === 'string' && text; }) : [];
  }

  // After 'Selected:', one line per warning the box itself reports for this pane's agent. A row with
  // no `machine` tag adds nothing and issues no read; a cold cache defers to the registry read and
  // asks the pane to redraw (never a spinner — the pane keeps its existing "unavailable" state).
  function appendMachineReachNotes(pane, agent, session, row, del, context) {
    var tag = machineTagOf(session, row);
    if (!tag) return;
    var rows = machinesRegistryCached();
    if (!rows) {
      loadMachinesRegistry(context).then(function(fresh) {
        if (!fresh || !del || typeof del.onRegistryLoaded !== 'function') return;
        del.onRegistryLoaded();
      });
      return;
    }
    var machineRow = rows.filter(function(candidate) {
      return candidate && String(candidate.instanceId) === tag.id;
    })[0];
    machineReachWarnings(machineRow, agent).forEach(function(text) {
      pane.appendChild(textLine('memda-model-effort-note', text));
    });
  }

  function ensureRequestLoaded(sessionId, context) {
    var cache = modelContextCache(context, 'leadRequest');
    var loaded = cache && cache.loaded;
    if (!cache || loaded) return;
    cache.loaded = 'loading';
    var cacheGeneration = _requestCacheGeneration;
    var versionAtStart = cache.version || 0;
    var requestAtStart = cache.request;
    // A frame / local write that landed while this read was in flight, or a reset, is newer than the read.
    var stillOwnsRead = function() {
      return modelContextCurrent(context)
        && cacheGeneration === _requestCacheGeneration
        && versionAtStart === (cache.version || 0)
        && requestAtStart === cache.request
        && cache.loaded === 'loading';
    };
    api('GET', '/api/sessions/' + encodeURIComponent(sessionId) + '/lead-model/request', undefined, context).then(function(res) {
      if (res.privatePaused || !stillOwnsRead()) return;
      cache.loaded = 'done';
      if (res.ok) cache.request = res.body.request || null;
      context.host.repopulate(sessionId);
    }, function() {
      if (!modelContextCurrent(context)) return;
      // expected: best-effort read of the last request; the WS frame stream still decorates the chip
      if (stillOwnsRead()) cache.loaded = 'done';
    });
  }

  // True while a lead-model request for this session is queued, relaunching or awaiting its confirming
  // turn (the states that decorate the chip). The relaunch parks the session for a moment; a surface that
  // hides the control for non-live sessions keeps it while this holds, so the request note stays visible.
  function hasActiveRequest(sessionId, context) {
    context = context || captureModelContext(sessionId);
    var cache = context && modelContextCache(context, 'leadRequest');
    return !!(cache && requestDecoration(cache.request));
  }

  function handleRequestFrame(msg, context) {
    var request = msg && msg.request;
    if (!request || !request.ctm_session_id) return;
    var sessionId = String(request.ctm_session_id);
    context = context || captureModelContext(sessionId, request.agent);
    if (!context || !modelContextCurrent(context)) return;
    var cache = modelContextCache(context, 'leadRequest');
    var toastCache = modelContextCache(context, 'requestToast');
    var prev = cache.request;
    cacheRequest(cache, request);
    var key = request.id + ':' + (request.phase || request.state) + ':' + request.state + ':' + (request.reason || '');
    if (toastCache.key !== key && (!prev || prev.id !== request.id || prev.state !== request.state || prev.phase !== request.phase)) {
      toastCache.key = key;
      var h = context.host;
      var t = requestToast(request, h.labelFor, leadCatalogOf(context));
      if (t) h.toast(t.message, { type: t.type, key: 'lead-model-' + sessionId, rateLimitMs: 0 });
    }
    if (modelContextCurrent(context)) context.host.repopulate(sessionId);
  }

  function cancelRequest(sessionId, context) {
    context = context || captureModelContext(sessionId);
    if (!context || !modelContextCurrent(context)) return Promise.resolve(modelPausedResult());
    var cache = modelContextCache(context, 'leadRequest');
    return api('DELETE', '/api/sessions/' + encodeURIComponent(sessionId) + '/lead-model/request', undefined, context).then(function(res) {
      if (!modelContextCurrent(context) || res.privatePaused) return modelPausedResult();
      if (res.ok && res.body && res.body.request) { cacheRequest(cache, res.body.request); context.host.repopulate(sessionId); return; }
      context.host.toast(leadErrorMessage(res.status, res.body), { type: 'error', key: 'lead-model-cancel-' + sessionId });
    }, function(err) {
      if (!modelContextCurrent(context)) return modelPausedResult();
      context.host.toast('Could not cancel the pending model switch: ' + String(err && err.message || err), { type: 'error', key: 'lead-model-cancel-' + sessionId });
    });
  }

  // A session just became the visible one (_syncTabbarSessionControls): always ask the page for one re-render,
  // because the chip on screen may be a surface disposed and lazily recreated under the same id/agent
  // (activateTab → createTerminal mounts a FRESH '(detecting…)' chip). Painting is unconditional; whether
  // anything must be READ is still decided by syncChip → ensureRequestLoaded / ensureDelegate TTLs.
  function activate(sessionId, context) {
    context = context || captureModelContext(sessionId);
    if (!context || !modelContextCurrent(context)) return;
    context.host.repopulate(sessionId);
  }

  // What the chip's two non-lead parts show for a session: the request decoration and the
  // delegate segment's label / tooltip / aria-label. Desktop syncChip and the phone header both
  // render from this, so the strings cannot drift. Only the session(s) on screen read the server:
  // updateAllModelSwitchers() populates EVERY chip at boot, and N parked tabs must not become N
  // Memda reads. activate() covers a tab becoming visible.
  function chipModel(sessionId, context) {
    var h = context ? context.host : host();
    var observedSession = h.session(sessionId);
    var observedAgent = observedSession ? h.agentOf(observedSession) : '';
    // Gemini / OpenCode chips are a read-only native-model presentation from the session row the page
    // already holds: no owner-scoped context, no request / delegate reads, no cache.
    var canConfigureLead = !!context || !!CHIP_LEAD_CONTROL[observedAgent];
    if (!canConfigureLead && !AGENT_LABEL[observedAgent]) return null;
    if (canConfigureLead) {
      context = context || captureModelContext(sessionId, null, h);
      if (!context || !modelContextCurrent(context)) return null;
    }
    var agent = context ? context.agent : observedAgent;
    if (canConfigureLead && h.isOnScreen(sessionId)) {
      ensureRequestLoaded(sessionId, context);
      // A dsh lead reads the SAME delegate ladder as every other switchable agent. Its
      // bottom rung is inherit-lead (the lead's own live pair), so the chip has an honest
      // answer instead of the old "not available yet".
      ensureDelegate(sessionId, agent, context);
    }
    var delegateCache = context ? modelContextCache(context, 'delegate') : null;
    var requestCache = context ? modelContextCache(context, 'leadRequest') : null;
    var entry = delegateCache && delegateCache[sessionId];
    var label;
    var effort = '';
    var sourceWords = '';
    var unavailable = '';
    if (entry && entry.effective) {
      label = delegateDisplay(entry.effective, h.labelFor);
      effort = delegateEffort(entry.effective);
      sourceWords = SOURCE_LABEL[entry.effective.source] || entry.effective.source || '';
    } else if (entry && entry.status === 'error') {
      label = '?';
      unavailable = 'Delegate model unavailable (' + (entry.error || 'Memda not reachable') + '). Click to open the picker.';
    } else {
      label = '…';
      unavailable = 'Reading the delegate model…';
    }
    var s = h.session(sessionId);
    var currentModel = h.currentModelOf(s);
    var modelState = h.modelStateOf(s);
    var sessionRequest = canConfigureLead && requestCache ? requestCache.request : null;
    var presentation = leadPresentation(currentModel, sessionRequest, modelState, s);
    var leadEffort = modelState ? (presentation.effort || '') : h.leadEffortOf(s);
    var leadLabel = presentation.modelId ? h.labelFor(MODEL_PRESENTATION.leadRouteDisplayId(s, presentation.modelId, presentation.providerId))
      : presentation.state === 'unknown' ? 'Model unavailable' : '';
    if (presentation.state === 'awaiting_turn' || presentation.state === 'selected-awaiting-turn') {
      leadEffort = modelState ? (presentation.effort || '') : String((sessionRequest && sessionRequest.effort) || '');
    }
    var summary = !canConfigureLead
      ? 'Lead: ' + (leadLabel || 'detecting…') + (leadEffort ? ', ' + leadEffort + ' effort' : '') + '. Native model details are read-only.'
      : unavailable || delegationPresentation.markDelegateNotApplied(chipSummary(leadLabel, leadEffort, label, effort, sourceWords), entry && entry.effective, sessionSubagentPick(s));
    if ((presentation.state === 'awaiting_turn' || presentation.state === 'selected-awaiting-turn') && canConfigureLead && !unavailable) {
      summary = summary.replace('Lead: ' + leadLabel, 'Lead: ' + leadLabel + ' (selected; verifying on next turn)');
    }
    // The ONE shared lead status/detail construction (the tooltip, the desktop detail pane and
    // the phone sheet all read it, so no surface can contradict another).
    var leadDetail = MODEL_PRESENTATION.leadDetailText(presentation, modelState, h.labelFor, leadEffort);
    return {
      agent: agent,
      request: canConfigureLead ? requestDecoration(sessionRequest, h.labelFor) : null,
      lead: {
        effort: leadEffort, label: leadLabel, modelId: presentation.modelId, state: presentation.state,
        providerId: presentation.providerId || null, source: presentation.source || null,
        selectedValue: presentation.selectedValue || null, lastUsedValue: presentation.lastUsedValue || null,
        observedModelId: presentation.observedModelId || null, authorityTyped: presentation.typed === true,
        title: (modelState || presentation.typed === true) ? leadDetail : '',
      },
      delegate: canConfigureLead
        ? { label: label, effort: effort, title: summary, ariaLabel: unavailable ? unavailable : summary }
        : { label: '', effort: '', title: summary, ariaLabel: summary },
    };
  }

  // Paint a decoration onto a .model-request-note built by createRequestNote.
  function paintRequestNote(note, deco) {
    if (!note) return;
    var textNode = note.querySelector('.model-request-text');
    var cancel = note.querySelector('.model-request-cancel');
    note.hidden = !deco;
    note.classList.toggle('model-request-dim', !!(deco && deco.dim));
    note.dataset.requestState = deco ? deco.state : '';
    if (textNode && textNode.textContent !== (deco ? deco.text : '')) textNode.textContent = deco ? deco.text : '';
    note.title = deco ? deco.title : '';
    if (cancel) cancel.hidden = !(deco && deco.cancellable);
  }

  // The chip carries the combined lead + delegate tooltip / aria-label (paintChipLabels); its label shows
  // only the lead model.
  function paintChipLabels(chip, delegate) {
    if (!chip || !delegate) return;
    // The caller (populateModelSwitcher) sets chip.title to the lead's own detail line; ours goes first and that
    // line stays below it. A title that already starts with ours is our own previous paint.
    var current = String(chip.title || '');
    if (current.indexOf('Lead: ') !== 0 && current.indexOf('⚠ Lead: ') !== 0 && current.indexOf('Delegate model') !== 0 && current !== 'Reading the delegate model…') chip.dataset.titleBase = current;
    var base = chip.dataset.titleBase || '';
    chip.setAttribute('aria-label', delegate.ariaLabel);
    chip.title = base ? delegate.title + '\n' + base : delegate.title;
  }

  // Called from populateModelSwitcher after the lead chip is rendered. Idempotent and cheap: it
  // only touches the request note and the delegate button, never the lead button's label.
  function syncChip(sessionId, chip) {
    if (!chip || !chip.parentElement) return;
    var control = chip.parentElement;
    var model = chipModel(sessionId);
    if (!model) return;
    paintRequestNote(control.querySelector('.model-request-note'), model.request);
    paintChipLabels(chip, model.delegate);
  }

  // The note node createSessionModelControl places beside the lead button.
  function createRequestNote(sessionId, context) {
    context = context || captureModelContext(sessionId);
    var note = el('span', 'model-request-note');
    note.hidden = true;
    note.dataset.sessionId = sessionId;
    note.setAttribute('role', 'status');
    note.setAttribute('aria-live', 'polite');
    note.appendChild(el('span', 'model-request-text'));
    var cancel = el('button', 'model-request-cancel', '✕');
    cancel.type = 'button';
    cancel.hidden = true;
    cancel.title = 'Cancel the pending model switch';
    cancel.setAttribute('aria-label', 'Cancel the pending model switch');
    cancel.addEventListener('click', function(e) { e.stopPropagation(); cancelRequest(sessionId, context); });
    note.appendChild(cancel);
    return note;
  }

  // ----- picker -----
  // BOTH per-owner reads are generation-scoped by the lifetime's read coordinator (`life.reads`),
  // which owns the generation/revision, the operation identity, the per-view failure mark, the last
  // accepted snapshot, the receipt `isCurrent()` closure and the ONE coalesced notification per
  // operation; the picker supplies only the transport and the rendering, never a generation stamp and
  // never a cache read to decide who won. An INERT answer (`{privatePaused:true}`) means the
  // operation lost ownership: it carries no data and NO caller may fall back to a retained snapshot.
  // The small native options GET: one read per VIEW and generation (Lead + Delegate coalesce the same
  // view's in-flight GET), so a genuinely NEW view or explicit Refresh reads its own and an externally
  // changed configured default arrives without a browser notification.
  // `notificationKey` is this caller's stable role key for the settlement notification ('lead'/'delegate'):
  // Lead and Delegate share the view but never their renderer ctl, so each role is notified for itself.
  function readOptions(sessionId, context, view, viewToken, ctl, notificationKey) {
    return privateModelLifetime().reads.consume(context, {
      name: 'leadOptions', view: view, viewToken: viewToken, ctl: ctl, notificationKey: notificationKey,
      start: function() {
        return api('GET', '/api/sessions/' + encodeURIComponent(sessionId) + '/lead-model/options', undefined, context, view, viewToken)
          .then(function(res) {
            if (res.privatePaused) return null;
            if (!res.ok) return { error: leadErrorMessage(res.status, res.body) };
            return { value: res.body };
          });
      },
    });
  }

  // The routed catalog walk: ONE walk per owner generation, shared by both tabs and every reopen of the
  // same context, one failed attempt per view and generation, stale-if-error (a failure keeps the last
  // accepted catalog and names the reason only when there is nothing to serve).
  function readCatalog(context, view, viewToken, ctl, notificationKey) {
    return privateModelLifetime().reads.read(context, {
      name: 'catalog', view: view, viewToken: viewToken, shared: true, ctl: ctl, notificationKey: notificationKey,
      start: function() { return loadCatalog(context, view).then(function(catalog) { return catalog ? { value: catalog } : null; }); },
    });
  }

  // The ONE visible mark that a group's rows are a RETAINED snapshot rather than this view's own
  // freshly accepted one. It reuses the existing generic row badge (no new CSS, asset or wording), and
  // only qualifies rows the STALE read itself produced: a row carrying an independent current
  // observation (`row.current`), Delegate's 'Same as lead' inherit row and pref/vendor-only facts are
  // never marked, nor are the footer, the group labels or the chip. It disappears as soon as that
  // read's own current snapshot is accepted.
  function markCachedRows(built, optionsCached, catalogCached, options) {
    var stale = optionsCached ? Object.create(null) : null;
    if (stale && options) {
      (options.rows || []).forEach(function(r) { if (r && r.value != null) stale[String(r.value)] = true; });
      if (options.cli_default && options.cli_default.value != null) stale[String(options.cli_default.value)] = true;
    }
    (built && built.groups ? built.groups : []).forEach(function(group) {
      var routed = String(group.id || '').indexOf('routed:') === 0;
      (group.rows || []).forEach(function(row) {
        var data = row.data || {};
        var value = String(data.model != null ? data.model : data.value);
        if (row.current || (routed ? !catalogCached : (!stale || data.lane === 'inherit' || data.lane === 'routed' || stale[value] !== true))) return;
        row.badges = (row.badges || []).concat([{ text: 'Cached', tone: 'muted', title: 'Refresh to verify these model options' }]);
      });
    });
    return built;
  }

  // Every row of a built answer becomes unselectable, each stating the same reason (both renderers turn
  // `row.disabled` into a blocked row whose title is the reason).
  function markRowsDisabled(built, reason) {
    var disabled = { reason: String(reason || '') };
    (built && Array.isArray(built.groups) ? built.groups : []).forEach(function(group) {
      (group && Array.isArray(group.rows) ? group.rows : []).forEach(function(row) { row.disabled = disabled; });
    });
    return built;
  }

  function loadCatalog(context, view) {
    var h = context && context.host;
    var life = privateModelLifetime();
    if (!h || !life || typeof h.fetchAllModelPages !== 'function' || !modelContextCurrent(context) ||
        (view && !life.viewCurrent(view))) return Promise.resolve(null);
    return life.run(context, function(operation) {
      return h.fetchAllModelPages('/api/models/coding-catalog', {
        restartOnInvalidToken: true,
        token: operation.token,
        fetchImpl: operation.fetchImpl,
        signal: operation.signal,
        isCurrent: operation.isCurrent,
        verifyCurrent: operation.verifyCurrent,
      });
    }, view).then(function(res) {
      if (!modelContextCurrent(context) || (view && !life.viewCurrent(view)) || (res && res.privatePaused) || !res) return null;
      return { items: res.items || [], providers: (res.first && res.first.providers) || [] };
    });
  }

  function textLine(className, text) { return el('div', className, text); }

  // The Effort row both detail panes share: Default + the server's levels, the Memda classes.
  // spec = { values, modelDefault, selected, fixed, note, onPick }. `fixed` (a sentence) replaces the buttons.
  function appendEffortRow(pane, spec) {
    pane.appendChild(textLine('memda-model-effort-label', 'Effort'));
    if (spec.fixed || !spec.values || !spec.values.length) {
      pane.appendChild(textLine('memda-model-effort-fixed', spec.fixed || 'Uses the model’s default'));
      return;
    }
    var choices = el('div', 'memda-model-effort-choices');
    [''].concat(spec.values).forEach(function(value) {
      var button = el('button', 'memda-model-effort-choice');
      button.type = 'button';
      button.dataset.effort = value;
      var text = effortLabel(value);
      if (value && spec.modelDefault && value === spec.modelDefault) text += ' · model default';
      button.textContent = text;
      var on = (spec.selected || '') === value;
      if (on) button.classList.add('selected');
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
      button.addEventListener('click', function() { spec.onPick(value); });
      choices.appendChild(button);
    });
    pane.appendChild(choices);
    if (spec.note) pane.appendChild(textLine('memda-model-effort-note', spec.note));
  }

  function leadEffortNote(agent, modelDefault) {
    if (agent === 'codex') return 'Default: your Codex config, else the model’s default' + (modelDefault ? ' (' + modelDefault + ')' : '') + '.';
    return agent === 'dsh' ? 'Default: the harness’s own setting for this model.' : 'Default: Claude Code’s own setting for this model.'; // Never Claude Code’s setting on a DeepSeek Harness tab
  }

  // The Route line — the pane opener ONLY when there is more than one route to
  // pick; a single-route row states its one truth as plain text. `chosen` compares
  // (provider_id, model_id). Used by both detail nodes. handlers = { onRoutes() }.
  function appendRouteLine(pane, data, handlers) {
    if (!data) return;
    var routes = Array.isArray(data.routes) ? data.routes : [];
    var chosen = routes.filter(function(r) { return sameRoute(r, data.route_id, data.model); })[0] || null;
    var many = routes.length > 1 || Number(data.route_count || 0) > 1;
    if (!many) {
      pane.appendChild(textLine('memda-model-effort-note', 'Route: ' + (chosen ? routeChipLabel(chosen) : (data.route_id || 'auto'))));
      return;
    }
    // The middle word says which route this is: the catalog's first route is 'preferred',
    // anything the user picked over it is 'pinned'.
    var first = routes[0];
    var pinnedWord = chosen && first
      && String(chosen.provider_id || '') === String(first.provider_id || '')
      && String(chosen.model_id || '') === String(first.model_id || '') ? 'preferred' : 'pinned';
    var label = 'Route: ' + (chosen ? routeChipLabel(chosen) : (data.route_id || 'auto'))
      + ' · ' + pinnedWord + ' of ' + (data.route_count || routes.length) + ' · change';
    var routeLine = el('button', 'memda-model-effort-note ctm-route-line', label);
    routeLine.type = 'button';
    routeLine.title = chosen ? String(chosen.provider_id || '') : String(data.route_id || '');
    routeLine.addEventListener('click', function() { if (handlers && handlers.onRoutes) handlers.onRoutes(); });
    pane.appendChild(routeLine);
  }

  // The route pane's DOM — one radio per route (title = provider_id / model_id)
  // plus the back button, the loading/error notes and the closing note. Both detail nodes call
  // it; handlers = { onRoutePick(providerId, modelId), onRoutesClose(), note? }.
  function appendRoutePane(pane, paneModel, handlers) {
    handlers = handlers || {};
    pane.appendChild(textLine('memda-model-effort-label', 'Route'));
    var back = el('button', 'memda-model-effort-note ctm-route-back', '← back to effort');
    back.type = 'button';
    back.addEventListener('click', function() { if (handlers.onRoutesClose) handlers.onRoutesClose(); });
    pane.appendChild(back);
    var list = el('div', 'ctm-delegate-routes');
    list.setAttribute('role', 'radiogroup');
    paneModel.items.forEach(function(item) {
      var button = el('button', 'ctm-delegate-route');
      button.type = 'button';
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', item.selected ? 'true' : 'false');
      button.disabled = !!item.disabled;
      button.title = String(item.provider_id || '') + ' / ' + String(item.model_id || '');
      button.appendChild(el('span', null, item.label));
      if (item.facts && item.facts.length) {
        button.appendChild(el('span', 'ctm-delegate-route-facts', ' · ' + item.facts.join(' · ')));
      }
      button.addEventListener('click', function() { if (!item.disabled && handlers.onRoutePick) handlers.onRoutePick(item.provider_id, item.model_id); });
      list.appendChild(button);
    });
    pane.appendChild(list);
    if (paneModel.loading) pane.appendChild(textLine('memda-model-effort-note', 'Checking route health…'));
    if (paneModel.error) pane.appendChild(textLine('memda-model-effort-note', 'Route health unavailable: ' + paneModel.error));
    pane.appendChild(textLine('memda-model-effort-note',
      handlers.note || 'Picking a route pins it for this model. Preferred is what Memda chooses on its own.'));
  }

  // `lead` = { efforts: { values, model_default }, effort (draft), onPick, routePane,
  // onRoutes, onRoutesClose, onRoutePick }.
  function leadDetailNode(sessionId, agent, row, lead, context) {
    var pane = el('div', 'ctm-session-picker-detail');
    // `context` is null only for a read-only native agent (Gemini / OpenCode): no CTM request to show.
    var h = context ? context.host : host();
    var s = h.session(sessionId);
    var current = h.currentModelOf(s);
    var presentation = leadPresentationForSession(sessionId, current, context);
    var modelState = h.modelStateOf(s);
    var requestCache = context ? modelContextCache(context, 'leadRequest') : null;
    var request = requestCache ? requestCache.request : null;
    var routedRow = !!(row && row.data && row.data.lane === 'routed');
    pane.appendChild(textLine('memda-model-config-eyebrow', routedRow ? 'LEAD · via gateway' : 'LEAD · this session'));
    pane.appendChild(textLine('memda-model-config-title', row ? (row.data.label || row.label) : (presentation.modelId ? h.labelFor(presentation.modelId) : 'Model details')));
    var observedEffort = modelState ? (presentation.effort || '') : h.leadEffortOf(s);
    // A typed authority's own source only — the raw meta source is never borrowed to attribute
    // a model the session is not running.
    var source = presentation.typed === true ? (presentation.source || '') : (presentation.source || h.modelSourceOf(s));
    var transition = MODEL_PRESENTATION.requestTransitionPresentation(request);
    var pendingCtmRequest = !!(request && transition && transition.headline === 'target-pending' && !request.effort_only);
    if (routedRow) {
      // The routed row's "What changes" facts, one line each (the effort row and note follow).
      var route = (Array.isArray(row.data.routes) ? row.data.routes : []).filter(function(r) {
        return String(r && r.provider_id || '') === String(row.data.route_id || '');
      })[0] || null;
      pane.appendChild(textLine('memda-model-effort-label', 'What changes'));
      pane.appendChild(textLine('memda-model-effort-note', 'Runs through ' + (route ? routeChipLabel(route) : routeChipLabel({ provider_id: row.data.route_id }))
        + ' and is billed there — not your ' + (agent === 'codex' ? 'ChatGPT plan' : 'Claude subscription')));
      if (agent === 'codex') pane.appendChild(textLine('memda-model-effort-note', 'CTM gives Codex this model’s settings: '
        + (typeof row.data.context_window === 'number' && row.data.context_window > 0 ? 'a ' + row.data.context_window.toLocaleString('en-US') + '-token context and ' : '')
        + ((lead && lead.efforts && lead.efforts.values || []).length ? lead.efforts.values.join('/') + ' effort' : 'no adjustable effort') + '.'));
      if (row.data.chat_translate) pane.appendChild(textLine('memda-model-effort-note', 'No image input — pasted images are replaced by a note'));
      if (agent === 'claude') pane.appendChild(textLine('memda-model-effort-note', 'Claude web search, Remote Control and claude.ai connectors are off'));
      if (typeof row.data.context_window === 'number' && row.data.context_window > 0) {
        pane.appendChild(textLine('memda-model-effort-note', 'Context window: ' + row.data.context_window.toLocaleString('en-US') + ' tokens'));
      }
      // The same Route line the Delegate pane has — the routed row's route is choosable.
      appendRouteLine(pane, row.data, { onRoutes: lead && lead.onRoutes });
    } else {
      if (presentation.modelId || presentation.typed === true) {
        var statusLine = MODEL_PRESENTATION.leadStatusPrefix(presentation, modelState);
        pane.appendChild(textLine('memda-model-config-provider', (presentation.modelId
          ? statusLine + withEffort(h.labelFor(presentation.modelId), observedEffort) : statusLine)
          + (source ? ' · ' + source.replace(/:/g, ' ') : '')));
      } else {
        pane.appendChild(textLine('memda-model-config-provider', 'Current: (detecting…)'));
      }
      MODEL_PRESENTATION.authorityDetailNotes(presentation).forEach(function(note) {
        pane.appendChild(textLine('memda-model-effort-note', note));
      });
      if (modelState && presentation.state === 'unknown') {
        pane.appendChild(textLine('memda-model-effort-note', 'Model state unknown · no observed model'));
      }
      if (presentation.state === 'last-used' && presentation.selectedValue) {
        pane.appendChild(textLine('memda-model-effort-note', 'Prior selection: ' + presentation.selectedValue));
      }
      if (!modelState && pendingCtmRequest) {
        pane.appendChild(textLine('memda-model-effort-note', 'Previously recorded model: '
          + (current ? withEffort(h.labelFor(current), observedEffort) : '(unknown)')));
      } else if (presentation.lastUsedValue && presentation.state !== 'last-used') {
        pane.appendChild(textLine('memda-model-effort-note', 'Last used: ' + h.labelFor(presentation.lastUsedValue)));
      } else if (!presentation.lastUsedValue && presentation.observedModelId
        && (presentation.state !== 'last-observed' || presentation.observedModelId !== presentation.modelId)) {
        pane.appendChild(textLine('memda-model-effort-note', 'Last observed: ' + h.labelFor(presentation.observedModelId)));
      }
    }
    // When this session runs on a stored gateway route, the Provider note names it, for any row.
    var leadRoute = lead && lead.leadRoute;
    if (leadRoute && leadRoute.route_id) {
      pane.appendChild(textLine('memda-model-effort-note', 'Provider: via gateway · ' + leadRouteLabel(leadRoute.route_id, leadCatalogOf(context))));
    } else if (presentation.providerId) {
      pane.appendChild(textLine('memda-model-effort-note', 'Provider: ' + presentation.providerId));
    }
    if (modelState && !pendingCtmRequest && presentation.state === 'selected-awaiting-turn') {
      pane.appendChild(textLine('memda-model-effort-note', 'Native model state · verifying on the next completed turn'));
    }
    if (modelState && presentation.state === 'last-observed') {
      pane.appendChild(textLine('memda-model-effort-note', 'Restored model state · waiting for fresh evidence'));
    }
    if (pendingCtmRequest) pane.appendChild(textLine('memda-model-effort-note', 'CTM request · verifying on the next completed turn'));
    // While this row's route pane is open it REPLACES the effort row, exactly as on the
    // Delegate tab. The note names what a Lead pick is — a draft until "Use for this session".
    var leadRoutePane = lead && lead.routePane;
    if (routedRow && row && leadRoutePane && leadRoutePane.key === row.key) {
      appendRoutePane(pane, routePaneModel(row.data, leadRoutePane, agent), {
        onRoutePick: lead.onRoutePick,
        onRoutesClose: lead.onRoutesClose,
        note: 'Picking a route applies when you use this model for the session.',
      });
    } else if (row && lead && agent !== 'opencode') {
      // An OpenCode row has NO effort control — its variant list is read-only row text — so the
      // Effort row (and its Claude/Codex default sentence) is simply not drawn here.
      var efforts = lead.efforts || { values: [], model_default: null };
      appendEffortRow(pane, { values: efforts.values, modelDefault: efforts.model_default, selected: lead.effort, note: leadEffortNote(agent, efforts.model_default), onPick: lead.onPick });
    }
    // The mode verdict is the footer's own sentence for OpenCode, so the Claude/Codex relaunch
    // note is not repeated in its detail pane.
    if (SWITCHABLE_AGENTS[agent] && agent !== 'opencode' && row && lead) pane.appendChild(textLine('memda-model-effort-note', leadNote(agent)));
    // The Claude "make default is not offered" note is skipped for a routed row (the disabled
    // button's title says it); it stays for a native Claude row.
    if (agent === 'claude' && row && lead && !routedRow) pane.appendChild(textLine('memda-model-effort-note', 'Claude Code’s default is its own setting, so “make default” is not offered here.'));
    var deco = requestDecoration(request, h.labelFor);
    if (deco && !pendingCtmRequest) pane.appendChild(textLine('memda-model-effort-note', 'Transition: ' + deco.text));
    return pane;
  }

  // `del` = { efforts: { values, modelDefault, fixed }, effort (draft), onPick,
  // view, onRoutes, onRoutesClose, onRoutePick }. `view` carries the tab's per-open state
  // (draftEffort, routePane, catalogItems) so the model half can compute Now / After
  // apply / the route pane.
  function delegateDetailNode(sessionId, agent, row, prefs, del, context) {
    var h = context.host;
    // The session projection's launch-time pick rides the normal session broadcast into
    // `meta.subagent_pick`; the model just reads it, no new WS message type.
    var session = typeof h.session === 'function' ? h.session(sessionId) : null;
    var view = Object.assign({}, del ? del.view : null, {
      subagentPick: sessionSubagentPick(session),
    });
    var model = delegateDetailModel(row, prefs, agent, h.labelFor, view);
    var pane = el('div', 'ctm-session-picker-detail');
    pane.appendChild(textLine('memda-model-config-eyebrow', model.eyebrow));
    pane.appendChild(textLine('memda-model-config-title', model.title));
    pane.appendChild(textLine('memda-model-config-provider', 'Lane: ' + model.lane));
    if (row && row.data && row.data.lane === 'routed') {
      appendRouteLine(pane, row.data, { onRoutes: del && del.onRoutes });
    } else {
      pane.appendChild(textLine('memda-model-effort-note', 'Route: ' + model.route));
    }
    // 'Selected:' — this line names the SAVED choice, not proof of what a child ran.
    pane.appendChild(textLine('memda-model-effort-label', 'Selected: ' + model.now));
    // For a BOX-owned session, whether that box can reach the route its own pick names.
    appendMachineReachNotes(pane, agent, session, row, del, context);
    if (model.subagents) {
      // The native launch status, the /delegate selection, the launch effort and
      // the pending action stay separate sentences.
      pane.appendChild(textLine('memda-model-effort-note', model.subagents.text));
      if (model.subagents.selection) pane.appendChild(textLine('memda-model-effort-note', model.subagents.selection));
      if (model.subagents.effortNote) pane.appendChild(textLine('memda-model-effort-note', model.subagents.effortNote));
      if (model.subagents.pendingAction) pane.appendChild(textLine('memda-model-effort-note', model.subagents.pendingAction));
    }
    if (model.nowGone) pane.appendChild(textLine('memda-model-effort-note', 'route gone: /delegate will refuse until you pick another route'));
    if (model.afterApply) pane.appendChild(textLine('memda-model-effort-label', 'After apply: ' + model.afterApply));
    if (model.routes) {
      // The route pane replaces the effort row and the ladder while it is open.
      appendRoutePane(pane, model.routes, {
        onRoutePick: del && del.onRoutePick,
        onRoutesClose: del && del.onRoutesClose,
      });
    } else if (row && del) {
      var e = del.efforts || {};
      appendEffortRow(pane, { values: e.values, modelDefault: e.modelDefault, fixed: e.fixed, selected: del.effort, note: del.effortNote, onPick: del.onPick });
    }
    var list = el('div', 'ctm-delegate-ladder');
    list.setAttribute('role', 'list');
    model.ladder.forEach(function(r) {
      var line = el('div', 'ctm-delegate-rung' + (r.winning ? ' ctm-rung-winning' : ''));
      line.setAttribute('role', 'listitem');
      line.dataset.rung = r.rung;
      line.textContent = r.label + ' — ' + r.value + (r.winning ? '  ← selected' : '');
      list.appendChild(line);
    });
    pane.appendChild(list);
    pane.appendChild(textLine('memda-model-effort-note', model.note));
    return pane;
  }

  // One route pane, two tabs. Owns the pane state (which row's pane is open, the
  // identity projection fetched for it, and a generation counter so a late answer never lands on a
  // new pane) plus the effects; each tab instantiates it with its own badge builder.
  // deps = { api, context, view, viewCurrent, rebadge(row, route) -> Badge[] }.
  function createRoutePaneController(deps) {
    var pane = { key: null, identity: null, loading: false, error: '', gen: 0 };
    function live() { return !deps.viewCurrent || deps.viewCurrent(); }
    function redetail(ctl) { if (ctl && ctl.redetail) ctl.redetail(); }
    function clear() { pane = { key: null, identity: null, loading: false, error: '', gen: pane.gen + 1 }; }
    return {
      state: function() { return pane; },
      // Open this row's route pane and fetch its identity projection (circuit / servable per
      // route). The GET answer shape is { identities: [ { identity_id, ..., routes: [ { provider_id,
      // model_id, circuit, servable, ... } ] } ] } (a named identity_id filter always returns the
      // routes-bearing shape); failures leave the pane usable.
      open: function(row, ctl) {
        if (!live()) return;
        if (!row || !row.data || row.data.lane !== 'routed' || !(Number(row.data.route_count || 0) > 1)) return;
        pane = { key: row.key, identity: null, loading: !!row.data.identity_id, error: '', gen: pane.gen + 1 };
        var p = pane;
        redetail(ctl);
        if (!row.data.identity_id) return;
        var gen = p.gen;
        deps.api('GET', '/api/models/identity?projection=grouped&identity_id=' + encodeURIComponent(row.data.identity_id),
          undefined, deps.context, deps.view).then(function(res) {
          if (pane.gen !== gen || !live() || res.privatePaused) return;
          p.loading = false;
          if (!res.ok || !res.body) {
            p.error = (res.body && (res.body.message || res.body.error)) || ('HTTP ' + res.status);
          } else {
            var idn = (res.body.identities || [])[0] || null;
            p.identity = idn && Array.isArray(idn.routes) ? { routes: idn.routes } : null;
            if (!p.identity) p.error = 'no route health for this identity';
          }
          redetail(ctl);
        }, function(err) {
          if (pane.gen !== gen || !live()) return;
          p.loading = false;
          p.error = String(err && err.message || err);
          redetail(ctl);
        });
      },
      close: function(ctl) { clear(); redetail(ctl); },
      // Pin this row to the picked route — a DRAFT. Only the row's own data (which
      // leadApplyBody reads) and its badges change; the row key is not changed, and nothing is sent
      // until "Use for this session". A route marked unusable by route_meta is never picked.
      pick: function(row, providerId, modelId, ctl) {
        if (!live()) return;
        if (!row || !row.data || !Array.isArray(row.data.routes)) return;
        var index = -1;
        for (var i = 0; i < row.data.routes.length; i++) {
          if (sameRoute(row.data.routes[i], providerId, modelId)) { index = i; break; }
        }
        if (index < 0) return;
        var r = row.data.routes[index];
        var meta = Array.isArray(row.data.route_meta) ? row.data.route_meta[index] : null;
        if (meta && meta.usable === false) return;
        row.data.route_id = String(r.provider_id || '');
        row.data.model = String(r.model_id || row.data.model || '');
        row.data.value = row.data.model;
        if (meta && meta.chat_translate !== undefined) row.data.chat_translate = !!meta.chat_translate;
        row.badges = deps.rebadge(row, r);
        clear();
        redetail(ctl);
        if (ctl && ctl.rerender) ctl.rerender();
      },
      onSelect: function(row) { if (pane.key && (!row || row.key !== pane.key)) clear(); },
      reset: function() { clear(); },
    };
  }

  // Every
  // delegate-pref write a session's picker makes carries `?ctm_session_id=<id>`, so the hub can
  // forward it to the box that owns the session (a write with no session stays hub-local).
  function prefWriteQuery(sessionId) {
    return '?ctm_session_id=' + encodeURIComponent(sessionId);
  }

  function putPref(sessionId, scopeKey, data, effort, context, view, viewToken) {
    return api('PUT', '/api/models/delegate-prefs' + prefWriteQuery(sessionId), {
      scope_key: scopeKey, lane: data.lane, model: data.model || '', identity_id: data.identity_id || '',
      route_id: data.route_id || '', display: data.display || '', effort: effort || '',
    }, context, view, viewToken);
  }

  // The Lead and Delegate tabs for a session, in CtmModelPicker's tab shape ({ id, label, actions,
  // loadRows, detail, onApply }). The desktop popover (open) and the phone bottom sheet
  // (public/m/model-sheet.js) both render these, so rows, details, actions, errors and toasts are
  // the same objects.
  function buildTabs(sessionId, agent, context) {
    var h = context ? context.host : host();
    var label = agentLabel(agent);
    // Gemini / OpenCode: one read-only tab over the session row the page already holds. It performs no
    // private read or write, so it needs no owner-scoped context or view.
    if (!SWITCHABLE_AGENTS[agent]) {
      var readOnlyTab = {
        id: 'lead',
        label: 'Model',
        sublabel: 'native observation · read-only',
        readOnly: true,
        value: function() {
          var p = leadPresentationForSession(sessionId, h.currentModelOf(h.session(sessionId)));
          return p.modelId ? h.labelFor(p.modelId) : 'detecting…';
        },
        loadRows: function() { return Promise.resolve({ groups: [], footer: 'Native model observation · read-only', emptyMessage: 'No model controls are available for this agent.' }); },
        detail: function() { return leadDetailNode(sessionId, agent, null, null, null); },
        actions: [],
      };
      return { title: label + ' model details', heading: '', tabs: [readOnlyTab], view: null };
    }
    context = context || captureModelContext(sessionId, agent, h);
    var life = privateModelLifetime();
    var view = context && life ? life.createView(context) : null;
    if (!context || !view || !life.viewCurrent(view)) return { title: 'Session model', heading: ROLE_HEADING, tabs: [], view: null };
    var delegateCache = modelContextCache(context, 'delegate');
    var requestCache = modelContextCache(context, 'leadRequest');
    function viewCurrent() { return life.viewCurrent(view); }
    var delegatePrefs = null;
    var options = null;    // the last lead options answer (rows carry efforts; stored_effort)
    // This view's reviewed snapshot (captured once, never rebuilt at click) and its renderer ctl.
    var actionSnapshot = null, applyCtl = null;
    var leadDraft = { key: null, effort: '' };
    var delegateDraft = { key: null, effort: '' };
    // The OpenCode Lead tab has ONE action, whose verdict arrives with the options answer
    // below (the Delegate tab is the shared one, added for OpenCode). Until then the verdict
    // is the conservative read-only one, so nothing is clickable before the capability is proven.
    var opencodeLead = agent === 'opencode';
    var opencodeMode = { line: null, switch_mode: 'read_only', reason: 'opencode_version_unknown' };
    var opencodeActions = [];
    // ONE route pane, two tabs — each tab instantiates the shared controller with its own
    // badge builder for a pinned route (Lead: leadRoutedBadges; Delegate: the route chip + status).
    var leadPane = createRoutePaneController({
      api: api, context: context, view: view, viewCurrent: viewCurrent,
      rebadge: function(row, route) {
        return leadRoutedBadges({ route_count: row.data.route_count }, route, row.data, options || {},
          leadPresentationForSession(sessionId, h.currentModelOf(h.session(sessionId)), context));
      },
    });
    var delegatePane = createRoutePaneController({
      api: api, context: context, view: view, viewCurrent: viewCurrent,
      rebadge: function(row, route) {
        return [routeChip({ route_count: row.data.route_count }, route)].concat(statusBadges(row.data, delegatePrefs));
      },
    });
    // null until loadRows succeeds: the catalog is unknown (Memda down), not empty —
    // routeGone treats null as 'cannot tell', never as gone.
    var catalogItems = null;
    var lastGroups = [];     // the groups of the last buildDelegateRows answer (for keyOfPick)

    // The role options' current value: model · effort, and for Delegate the winning rung.
    function leadRoleValue() {
      var s = h.session(sessionId);
      var presentation = leadPresentationForSession(sessionId, h.currentModelOf(s), context);
      var c = presentation.modelId;
      var pending = presentation.state === 'awaiting_turn' || presentation.state === 'selected-awaiting-turn';
      var effort = pending ? (presentation.effort || String((requestCache.request && requestCache.request.effort) || ''))
        : (presentation.effort || h.leadEffortOf(s));
      // An authoritative unknown is a fact, not "still detecting".
      return c ? withEffort(h.labelFor(c), effort) + (pending ? ' · verifying' : '')
        : presentation.typed === true ? 'Model unavailable' : 'detecting…';
    }
    function delegateRoleValue() {
      var e = delegateCache[sessionId];
      if (!e || !e.effective) return '…';
      var words = SOURCE_LABEL[e.effective.source] || '';
      return withEffort(delegateDisplay(e.effective, h.labelFor), delegateEffort(e.effective)) + (words ? ' (' + words + ')' : '');
    }

    function optionRow(value) {
      var rows = (options && options.rows) || [];
      for (var i = 0; i < rows.length; i++) if (rows[i].value === value) return rows[i];
      return null;
    }

    // Lead draft effort: the stored effort on the current model, else the carried draft when the new
    // row supports it, else Default. Idempotent for the same row. Routed rows carry the gateway's
    // own levels: the route publishes them, for both agents — never an agent-specific literal.
    function leadEffortsFor(row) {
      var d = row && row.data ? row.data : null;
      if (d && d.lane === 'routed') {
        var route = (Array.isArray(d.routes) ? d.routes : []).filter(function(r) { return String(r && r.provider_id || '') === String(d.route_id || ''); })[0] || null;
        return { values: agent === 'dsh' ? DSH_EFFORTS.slice(1) : (route && Array.isArray(route.reasoning_levels) ? route.reasoning_levels.slice() : []), model_default: null };
      }
      var r = d ? optionRow(d.value) : null;
      return agent === 'dsh' ? { values: DSH_EFFORTS.slice(1), model_default: null } : (r && r.efforts ? r.efforts : { values: [], model_default: null }); // Every dsh row offers the child's own ACP reasoning_effort levels (in-route AND gateway), on top of the row's own Default
    }
    function leadDraftFor(row) {
      if (!row) return leadDraft.effort;
      if (leadDraft.key !== row.key) {
        var values = leadEffortsFor(row).values || [];
        var pending = requestCache.request;
        var presentation = leadPresentationForSession(sessionId, h.currentModelOf(h.session(sessionId)), context);
        var observedEffort = h.modelStateOf(h.session(sessionId)) ? presentation.effort : '';
        var next = row.current ? String((pending && pending.state === 'awaiting_turn' ? pending.effort : observedEffort || options && options.stored_effort) || '') : leadDraft.effort;
        leadDraft = { key: row.key, effort: next && values.indexOf(next) >= 0 ? next : '' };
      }
      return leadDraft.effort;
    }
    // Apply is for a different model, or the same model at a different effort.
    function leadApplyDisabled(row) {
      // A Lead Apply also needs THIS view's own still-current reviewed snapshot.
      if (!life.actions.current(actionSnapshot)) return true;
      if (!row) return true;
      var pending = requestCache.request;
      var presentation = leadPresentationForSession(sessionId, h.currentModelOf(h.session(sessionId)), context);
      var observedEffort = h.modelStateOf(h.session(sessionId)) ? presentation.effort : '';
      var activeEffort = pending && pending.state === 'awaiting_turn' ? pending.effort : observedEffort || options && options.stored_effort;
      return !!row.current && leadDraftFor(row) === String(activeEffort || '');
    }

    // Delegate: the levels offered for a row's lane. Claude native: all five; Codex native: the
    // model's own levels when the lead options know it; an OpenCode native row carries the option row's
    // own `efforts.values` — `[]` on v1 (the 1.x TUI takes no variant, so no level is offered and
    // Apply PUTs `effort: ''`); routed: low..xhigh, none for a Codex lead; inherit: fixed.
    function delegateEffortsFor(row) {
      var d = row && row.data ? row.data : null;
      if (!d) return { values: [], modelDefault: null, fixed: '' };
      if (d.lane === 'inherit') return { values: [], modelDefault: null, fixed: 'Same as lead' };
      // The dsh bottom rung is the lead's own live pair -- the tab names it, it switches
      // nothing, and (like `inherit`) it offers no level of its own.
      if (d.lane === INHERIT_LEAD_LANE) return { values: [], modelDefault: null, fixed: INHERIT_LEAD_LABEL };
      if (d.lane === 'routed') return { values: agent === 'codex' ? [] : (agent === 'dsh' ? DSH_EFFORTS.slice(1) : ROUTED_EFFORTS.slice()), modelDefault: null, fixed: '' };
      if (agent === 'codex' || agent === 'opencode') {
        var r = optionRow(d.model);
        if (r && r.efforts) return { values: r.efforts.values || [], modelDefault: r.efforts.model_default || null, fixed: '' };
        // No option row to read: Codex keeps its five-level fallback, an OpenCode row offers nothing
        // (its CLI has no effort switch at all), so no level is ever invented for it.
        return { values: agent === 'opencode' ? [] : ALL_EFFORTS.slice(), modelDefault: null, fixed: '' };
      }
      return { values: agent === 'dsh' ? DSH_EFFORTS.slice(1) : ALL_EFFORTS.slice(), modelDefault: null, fixed: '' }; // A dsh row offers the same levels on the Delegate ladder (no dsh tab is rendered)
    }
    function delegateDraftFor(row) {
      if (!row) return delegateDraft.effort;
      if (delegateDraft.key !== row.key) {
        var values = delegateEffortsFor(row).values;
        var eff = delegatePrefs && delegatePrefs.effective;
        var next = row.current ? String((eff && eff.effort) || '') : delegateDraft.effort;
        delegateDraft = { key: row.key, effort: next && values.indexOf(next) >= 0 ? next : '' };
      }
      return delegateDraft.effort;
    }

    // The row key a banner button selects. Inherit and native are fixed keys; a
    // routed pick resolves to the last built row whose data equals it (null when absent —
    // selectKey is then a no-op but the button still renders).
    function keyOfPick(pick) {
      if (!pick) return null;
      if (pick.lane === 'inherit') return 'n:inherit';
      if (pick.lane === 'native') return 'n:' + String(pick.model || '');
      var key = null;
      lastGroups.forEach(function(group) {
        (group.rows || []).forEach(function(row) { if (!key && row.data && sameDelegatePick(row.data, pick)) key = row.key; });
      });
      return key;
    }

    // The OpenCode action's own eligibility. read_only has no switch to offer; every
    // switching mode (fresh_relaunch, resume_relaunch) is the plain switch. Its label is installed by
    // loadRows, when the mode verdict arrives.
    function opencodeApplyDisabled(row) {
      if (!row || !viewCurrent()) return true;
      if (opencodeMode.switch_mode === 'read_only') return true;
      return false;
    }
    if (opencodeLead) {
      // ONE action, no default-scope control: an OpenCode switch never writes the user's CLI default,
      // and `leadApplyBody` spells the scope from this action's id.
      opencodeActions.push({ id: 'session', label: opencodeActionLabel(opencodeMode), primary: true, disabled: opencodeApplyDisabled });
    }

    // Apply, one branch per mode verdict:
    //   fresh_relaunch  → POST the launch-model request, authorised by `expected_process_generation`
    //   resume_relaunch → the SAME POST; the server relaunches the conversation on the picked model
    //                     (the 1.x carrier moves it), for a native or a routed pick alike
    //   read_only       → nothing is offered, so nothing is sent
    async function opencodeApply(row) {
      if (opencodeMode.switch_mode === 'read_only') return { ok: false, message: opencodeFooter(opencodeMode) };
      var data = (row && row.data) || {};
      var routed = data.lane === 'routed';
      var value = String((routed ? data.model : data.value) || '');
      if (!value) return { ok: false, message: 'Pick a model first.' };
      var viewToken = life.viewToken(view);
      if (!viewCurrent()) return modelPausedResult();
      var body = {
        scope: 'session', model_id: value, request_kind: 'launch_model',
        client_request_id: 'lm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        // The CAS token the client echoes: the generation the options answer named.
        expected_process_generation: opencodeMode.process_generation == null ? '' : String(opencodeMode.process_generation),
      };
      if (routed) body.route_id = data.route_id; // the same two fields `leadApplyBody` sends for a routed Claude row
      try {
        var res = await api('POST', '/api/sessions/' + encodeURIComponent(sessionId) + '/lead-model', body, context, view, viewToken);
        if (!life.viewCurrent(view, viewToken) || res.privatePaused) return modelPausedResult();
        if (!res.ok || !res.body || !res.body.request) return { ok: false, message: leadErrorMessage(res.status, res.body) };
        cacheRequest(requestCache, res.body.request);
        if (life.viewCurrent(view, viewToken)) h.repopulate(sessionId);
        return { ok: true };
      } catch (err) {
        if (!life.viewCurrent(view, viewToken)) return modelPausedResult();
        return { ok: false, message: 'Could not reach CTM: ' + String(err && err.message || err) };
      }
    }

    var leadTab = {
      id: 'lead',
      label: 'Lead',
      sublabel: 'this session’s own model',
      value: leadRoleValue,
      searchPlaceholder: 'Search lead models',
      loading: { text: 'Loading models…', footer: 'Reading what ' + label + ' can switch to…' },
      actions: opencodeLead ? opencodeActions : [
        { id: 'session', label: 'Use for this session', primary: true, disabled: leadApplyDisabled },
        // "make default" is never offered for a gateway lead (the CLI default is a native
        // setting); the disabled button's title states why, per row.
        {
          id: 'session+default', label: 'Use and make default',
          disabled: function(row) {
            if (row && row.data && row.data.lane === 'routed') return true;
            if (agent === 'claude' || agent === 'dsh') return true; // Dsh's controller refuses scope:'session+default' (invalid_scope) — only 'session' is ever sent
            return leadApplyDisabled(row);
          },
          title: function(row) {
            if (row && row.data && row.data.lane === 'routed') return 'A gateway model can’t be your ' + (agent === 'codex' ? 'Codex' : 'Claude Code') + ' default';
            if (agent === 'claude' || agent === 'dsh') return agent === 'dsh' ? 'DeepSeek Harness has no CTM-held default' : 'Claude Code’s default is its own setting';
            return '';
          },
        },
      ],
      loadRows: function(ctl) {
        if (!viewCurrent()) return Promise.resolve(modelPausedRows('Private model access paused'));
        // A fresh load starts with the route pane closed, so a
        // pane left open by a previous open of the picker never survives into the rows it builds.
        leadPane.reset();
        // The native rows render as soon as the accepted options snapshot is available — never
        // gated on the multi-page catalog walk. When a same-owner catalog is already accepted the
        // rows come out complete; otherwise the footer says a walk is in flight, and the walk's
        // resolution re-renders this tab (ctl.reload) with the now-complete catalog.
        return life.verify(context).then(function(verified) {
          if (!verified || !viewCurrent()) return null;
          return readOptions(sessionId, context, view, undefined, ctl, 'lead');
        }).then(function(loaded) {
          // USE TIME: an INERT answer (ownership lost) or an envelope whose own predicate no longer holds
          // (entry/tag/generation/revision/owner/view moved on, no bump needed) builds no rows at all.
          if (!life.reads.consumed(loaded) || !viewCurrent()) return modelPausedRows('Private model access paused');
          // A genuine CURRENT failure (never a lost ownership) surfaces its own bounded error.
          if (loaded.value == null) return { groups: [], footer: '', error: { title: 'Could not load ' + label + ' models', detail: loaded.error } };
          options = loaded.value;
          // An OpenCode tab reads the SAME routed catalog as Claude/Codex — its rows are the CLI's own PLUS the gateway groups.
          if (opencodeLead) {
            opencodeMode = opencodeModeOf(options);
            if (opencodeActions[0]) opencodeActions[0].label = opencodeActionLabel(opencodeMode);
            var os = h.session(sessionId);
            var oCatalog = readCatalog(context, view, undefined, ctl, 'lead');
            var oCatalogError = !oCatalog.value && !oCatalog.pending ? (oCatalog.error || '') : '';
            var obuilt = buildLeadRows(options, opencodeQualifiedModel(h, os), requestCache.request, h.modelStateOf(os), {
              catalog: oCatalog.value, catalogError: oCatalogError,
              catalogErrorCode: oCatalogError ? (oCatalog.errorCode || '') : '',
              catalogPending: !oCatalog.value && !!oCatalog.pending,
              servableAgents: h.servableAgents, labelFor: h.labelFor, authority: os,
            });
            // A read-only verdict means there is nothing to pick — every row states why, so a row
            // can never be selected into an action that is not offered.
            if (opencodeMode.switch_mode === 'read_only') markRowsDisabled(obuilt, opencodeFooter(opencodeMode));
            return markCachedRows(obuilt, !life.reads.fresh(context, 'leadOptions', view), !oCatalog.fresh, options);
          }
          // This view's OWN accepted answer decides the snapshot; a late ignored one cannot.
          applyCtl = ctl || applyCtl;
          actionSnapshot = life.actions.snapshot(context, view, loaded);
          // The walk starts when the entry is not accepted for this generation and none is in
          // flight. An accepted catalog — this generation's, or a previous one still being
          // refreshed — is served now, and its landing re-renders this tab (readCatalog).
          var catalog = readCatalog(context, view, undefined, ctl, 'lead');
          var catalogError = !catalog.value && !catalog.pending ? (catalog.error || '') : '';
          var s = h.session(sessionId);
          var built = buildLeadRows(options, h.currentModelOf(s), requestCache.request, h.modelStateOf(s), {
            catalog: catalog.value, catalogError: catalogError,
            catalogErrorCode: catalogError ? (catalog.errorCode || '') : '',
            catalogPending: !catalog.value && !!catalog.pending,
            servableAgents: h.servableAgents, labelFor: h.labelFor, authority: s,
          });
          // Retained snapshots stay usable but visibly cached (the read's own freshness, not a guess).
          return markCachedRows(built, !life.reads.fresh(context, 'leadOptions', view), !catalog.fresh, options);
        }, function(err) {
          return viewCurrent()
            ? { groups: [], footer: '', error: { title: 'Could not load ' + label + ' models', detail: String(err && err.message || err) } }
            : modelPausedRows('Private model access paused');
        });
      },
      refresh: function() { if (viewCurrent()) life.reads.bump(context); },
      detail: function(row, ctl) {
        if (!viewCurrent()) return modelPausedRows('Private model access paused');
        var selectedEffort = row ? leadDraftFor(row) : '';
        life.setViewTarget(view, row ? String(row.key) + '\x1f' + selectedEffort : '');
        return leadDetailNode(sessionId, agent, row, row ? {
          efforts: leadEffortsFor(row),
          effort: selectedEffort,
          cliDefault: options && options.cli_default,
          leadRoute: options && options.lead_route,
          // The shared route pane, this tab's own controller instance.
          routePane: leadPane.state(),
          onRoutes: function() { leadPane.open(row, ctl); },
          onRoutesClose: function() { leadPane.close(ctl); },
          onRoutePick: function(providerId, modelId) { leadPane.pick(row, providerId, modelId, ctl); },
          onPick: function(value) { if (!viewCurrent()) return; leadDraft = { key: row.key, effort: value }; if (ctl && ctl.redetail) ctl.redetail(); },
        } : null, context);
      },
      // The Lead tab's route chip is actionable exactly like the Delegate tab's.
      onBadgeAction: function(row, action, ctl) {
        if (action === 'routes') leadPane.open(row, ctl);
      },
      onSelect: function(row) { leadPane.onSelect(row); },
      onApply: async function(row, actionId) {
        if (!row) return Promise.resolve({ ok: false, message: 'Pick a model first.' });
        // An OpenCode lead is a distinct request kind, guarded by the process generation instead
        // of the owner tuple — so it never touches the reviewed-snapshot machinery, which
        // cannot exist for a tab whose owner is not ready yet.
        if (opencodeLead) return opencodeApply(row);
        var effort = leadDraftFor(row);
        var target = String(row.key) + '\x1f' + effort;
        var viewToken = life.viewToken(view);
        if (!viewCurrent() || life.viewTarget(view) !== target) return modelPausedResult();
        // Capture THIS view's snapshot once, then prove the genuine verifier AND the snapshot.
        var snapshot = actionSnapshot;
        var snapshotOk = await life.actions.verify(snapshot);
        if (!viewCurrent() || !life.viewCurrent(view, viewToken)) return modelPausedResult();
        if (!snapshotOk) return { ok: false, message: leadApplyRefusalMessage(options, life.actions.guidance) };
        // A routed row names its gateway route; a current row is an effort-only change (leadApplyBody).
        var body = leadApplyBody(row, actionId, effort, (leadEffortsFor(row).values || []).length > 0);
        body.client_request_id = 'lm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
        // The reviewed snapshot's own detached tuple and revision — never a newer recomputed owner.
        body.expected_owner = snapshot.owner;
        body.expected_intent_revision = snapshot.intentRevision;
        try {
          var res = await api('POST', '/api/sessions/' + encodeURIComponent(sessionId) + '/lead-model', body, context, view, viewToken,
            { beforeSend: function() { return life.actions.current(snapshot); } });
          if (!life.viewCurrent(view, viewToken) || res.privatePaused) return modelPausedResult();
          // Only an ACTUAL 409 with a typed conflict code retires the snapshot, and only while
          // the captured read still owns this view — a LATE answer can never reload a newer snapshot.
          if (res.status === 409 && life.actions.conflict(res.body && res.body.code)) {
            if (actionSnapshot === snapshot && life.actions.invalidate(snapshot)) {
              actionSnapshot = null;
              if (applyCtl && typeof applyCtl.reload === 'function') applyCtl.reload();
            }
            return { ok: false, message: life.actions.guidance };
          }
          if (!res.ok || !res.body || !res.body.request) return { ok: false, message: leadErrorMessage(res.status, res.body) };
          cacheRequest(requestCache, res.body.request);
          if (life.viewCurrent(view, viewToken)) h.repopulate(sessionId);
          return { ok: true };
        } catch (err) {
          if (!life.viewCurrent(view, viewToken)) return modelPausedResult();
          return { ok: false, message: 'Could not reach CTM: ' + String(err && err.message || err) };
        }
      },
    };

    var delegateTab = {
      id: 'delegate',
      label: 'Delegate',
      sublabel: 'used by /delegate',
      value: delegateRoleValue,
      searchPlaceholder: 'Search delegate models',
      loading: { text: 'Loading models…', footer: 'Reading delegate models…' },
      actions: [
        { id: 'session', label: 'Use for this session', primary: true },
        { id: 'session+default', label: 'Use and make default for ' + label + ' leads' },
        // States its scope and is disabled while there is no session pick to clear.
        // `disabled` is a function of the selected row on both renderers and ignores it.
        { id: 'reset', label: 'Clear session pick', disabled: function() {
          var ladder = delegatePrefs && Array.isArray(delegatePrefs.ladder) ? delegatePrefs.ladder : [];
          var sessionRung = ladder.filter(function(r) { return r.rung === 'session'; })[0];
          return !(sessionRung && sessionRung.value);
        } },
      ],
      loadRows: function(ctl) {
        if (!viewCurrent()) return Promise.resolve(modelPausedRows('Private model access paused'));
        // A fresh load of the Delegate tab starts with the route pane closed —
        // a pane left open by a previous open of the picker (and any identity read still in
        // flight, killed by the gen bump) must not survive into the rows this load builds.
        delegatePane.reset();
        var fence = [life.reads.generation(), context.readRevision];
        return life.verify(context).then(function(verified) {
          if (!verified || !viewCurrent()) return null;
          // The catalog half reads the SAME shared read the Lead tab does — an in-flight walk
          // is awaited by exactly this open, a completed one is reused without a walk (an already
          // accepted catalog is served now while a newer walk runs behind it). The awaited walk's
          // OWN result is used, never a re-read of the cache entry after the await. The renderer's
          // ctl is forwarded to BOTH halves, so a retained same-owner snapshot may paint at once
          // while this load's own re-read is held (the guarded reload repaints when it lands).
          var catalogRead = readCatalog(context, view, undefined, ctl, 'delegate');
          // With the renderer's ctl a retained same-owner catalog paints at once (its rows are marked
          // stale; the walk's own landing reloads this tab), otherwise this load awaits its own walk.
          // Ownership lost arrives as INERT, never as the captured catalog and never as a bare
          // {catalog:null} (a legitimate "Memda is down") the aggregate could launder into rows.
          var catalogPart = ctl && catalogRead.value
            ? { value: catalogRead.value, error: '', code: '', isCurrent: catalogRead.isCurrent }
            : life.reads.settled(catalogRead);
          return Promise.all([
            readOptions(sessionId, context, view, undefined, ctl, 'delegate'),
            api('GET', delegateUrl(sessionId, agent), undefined, context, view),
            catalogPart,
          ]);
        }).then(function(parts) {
          // USE TIME: each ENVELOPE half is re-proved through its own predicate (a later operation
          // invalidates it immediately, no bump needed), so an inert half, a retired view or a superseded
          // generation/revision builds NO rows — the raw prefs half is covered by the fence above.
          if (!parts || !viewCurrent() || fence[0] !== life.reads.generation() || fence[1] !== context.readRevision ||
              !life.reads.consumed(parts[0]) || !life.reads.consumed(parts[2])) return modelPausedRows('Private model access paused');
          // Never `parts[0] || options`: a superseded/failed load may not republish the retained snapshot.
          options = parts[0].value;
          var prefsRes = parts[1];
          if (!prefsRes || !viewCurrent()) return modelPausedRows('Private model access paused');
          if (!prefsRes.ok || !prefsRes.body || !prefsRes.body.effective) {
            return { groups: [], footer: '', error: { title: 'Could not read the delegate model', detail: (prefsRes.body && (prefsRes.body.message || prefsRes.body.error)) || ('HTTP ' + prefsRes.status) } };
          }
          delegatePrefs = prefsRes.body;
          var entry = delegateCache[sessionId] || (delegateCache[sessionId] = { status: 'ok' });
          entry.status = 'ok'; entry.effective = delegatePrefs.effective; entry.ladder = delegatePrefs.ladder || []; entry.at = Date.now();
          // catalog: null when the fetch failed (unknown ≠ gone for routeGone), the items otherwise.
          catalogItems = (parts[2].value && Array.isArray(parts[2].value.items)) ? parts[2].value.items : null;
          var leadModelId = leadPresentationForSession(sessionId, h.currentModelOf(h.session(sessionId)), context).modelId;
          var built = buildDelegateRows({
            agent: agent,
            // A dsh lead's Delegate tab is routed-only (no native lane exists for it).
            routedOnly: !!ROUTED_ONLY_AGENTS[agent],
            prefs: delegatePrefs,
            // An OpenCode lead's native subagents ARE its CLI's own rows (value
            // `provider/model`), exactly like Codex's list; only a Claude lead narrows to its `--model` aliases.
            nativeRows: options ? (options.rows || []).filter(function(r) {
              return agent === 'codex' || agent === 'opencode' || r.kind === 'alias';
            }) : [],
            catalog: parts[2].value,
            catalogError: parts[2].error,
            cliDefault: options ? options.cli_default : null,
            servableAgents: h.servableAgents,
            labelFor: h.labelFor,
            leadLabel: leadModelId ? h.labelFor(leadModelId) : '',
          });
          // The successor lookup (`keyOfPick` scans these groups) is installed ONLY by this guarded
          // success block — an inert/paused/error result never clears a successor's rows, and checking
          // the current view alone could not tell A from B: they share one live view.
          lastGroups = built && Array.isArray(built.groups) ? built.groups : [];
          return markCachedRows(built, !!options && !life.reads.fresh(context, 'leadOptions', view),
            !life.reads.fresh(context, 'catalog', view), options);
        }, function(err) {
          return viewCurrent()
            ? { groups: [], footer: '', error: { title: 'Could not load delegate models', detail: String(err && err.message || err) } }
            : modelPausedRows('Private model access paused');
        });
      },
      refresh: function() { if (viewCurrent()) life.reads.bump(context); },
      detail: function(row, ctl) {
        if (!viewCurrent()) return modelPausedRows('Private model access paused');
        var selectedEffort = row ? delegateDraftFor(row) : '';
        life.setViewTarget(view, row ? String(row.key) + '\x1f' + selectedEffort : '');
        return delegateDetailNode(sessionId, agent, row, delegatePrefs, row ? {
          efforts: delegateEffortsFor(row),
          effort: selectedEffort,
          effortNote: delegateEffortNote(agent, row.data && row.data.lane),
          onPick: function(value) { if (!viewCurrent()) return; delegateDraft = { key: row.key, effort: value }; if (ctl && ctl.redetail) ctl.redetail(); },
          // The box's reach verdict arrives with the machines registry read; redraw the
          // pane once it lands so the reachability sentence appears without a re-open.
          onRegistryLoaded: function() { if (viewCurrent() && ctl && typeof ctl.redetail === 'function') ctl.redetail(); },
          view: { draftEffort: selectedEffort, routePane: delegatePane.state(), catalogItems: catalogItems },
          onRoutes: function() { delegatePane.open(row, ctl); },
          onRoutesClose: function() { delegatePane.close(ctl); },
          onRoutePick: function(providerId, modelId) { delegatePane.pick(row, providerId, modelId, ctl); },
        } : null, context);
      },
      onBadgeAction: function(row, action, ctl) {
        if (action === 'routes') delegatePane.open(row, ctl);
      },
      onSelect: function(row) { delegatePane.onSelect(row); },
      // The status strip under the search box: what is selected and what your default
      // is, each value a button that selects that row (no-op when the pick names no row).
      // The leading word is 'Selected', not 'In use' — this is the saved pref,
      // not evidence about what a spawned child ran.
      banner: function(ctl) {
        if (!viewCurrent() || !delegatePrefs || !delegatePrefs.effective) return null;
        var effective = delegatePrefs.effective;
        var ladder = Array.isArray(delegatePrefs.ladder) ? delegatePrefs.ladder : [];
        var defaultRung = ladder.filter(function(r) { return r.rung === 'default'; })[0];
        var defaultValue = defaultRung && defaultRung.value ? defaultRung.value : null;
        var strip = el('div', 'ctm-delegate-strip');
        strip.appendChild(el('span', null, 'Selected: '));
        var inUse = el('button', 'ctm-delegate-strip-link',
          withEffort(delegateDisplay(effective, h.labelFor), delegateEffort(effective)) + ' (' + (SOURCE_LABEL[effective.source] || effective.source) + ')');
        inUse.type = 'button';
        inUse.addEventListener('click', function() {
          var key = keyOfPick(effective);
          if (key && ctl && ctl.selectKey) ctl.selectKey(key);
        });
        strip.appendChild(inUse);
        // Tone 'warn' renders as the 'muted' class in both pickers —
        // TONE_CLASS in model-picker.js / model-sheet.js maps warn -> 'muted' (the
        // amber tag); there is no separate 'warn' CSS class, so this IS the warn tone.
        if (routeGone(effective, catalogItems)) strip.appendChild(el('span', 'memda-model-tag muted', 'route gone'));
        strip.appendChild(el('span', null, ' · Your default: '));
        if (defaultValue) {
          var dflt = el('button', 'ctm-delegate-strip-link',
            withEffort(delegateDisplay(defaultValue, h.labelFor), delegateEffort(defaultValue)));
          dflt.type = 'button';
          dflt.addEventListener('click', function() {
            var key = keyOfPick(defaultValue);
            if (key && ctl && ctl.selectKey) ctl.selectKey(key);
          });
          strip.appendChild(dflt);
          if (routeGone(defaultValue, catalogItems)) strip.appendChild(el('span', 'memda-model-tag muted', 'route gone'));
        } else {
          strip.appendChild(el('span', null, 'none'));
        }
        return strip;
      },
      onApply: async function(row, actionId) {
        var effort = row ? delegateDraftFor(row) : '';
        var target = row ? String(row.key) + '\x1f' + effort : '';
        var viewToken = life.viewToken(view);
        if (!viewCurrent() || (row && life.viewTarget(view) !== target) || !await life.verify(context) || !life.viewCurrent(view, viewToken)) return modelPausedResult();
        var scopeKey = 'session:' + sessionId;
        var done = async function(message) {
          if (!life.viewCurrent(view, viewToken)) return modelPausedResult();
          h.toast(message, { type: 'info', key: 'delegate-pref-' + sessionId, rateLimitMs: 0 });
          var refreshed = await refreshDelegate(sessionId, context, view, viewToken);
          return life.viewCurrent(view, viewToken) && !(refreshed && refreshed.privatePaused) ? { ok: true } : modelPausedResult();
        };
        var fail = function(res, what) { return { ok: false, message: what + ': ' + ((res.body && (res.body.message || res.body.error)) || ('HTTP ' + res.status)) }; };
        var unreachable = function(err) { return life.viewCurrent(view, viewToken) ? { ok: false, message: 'Could not reach CTM: ' + String(err && err.message || err) } : modelPausedResult(); };
        if (actionId === 'reset') {
          try {
            var reset = await api('DELETE', '/api/models/delegate-prefs/' + encodeURIComponent(scopeKey) + prefWriteQuery(sessionId), undefined, context, view, viewToken);
            if (!life.viewCurrent(view, viewToken) || reset.privatePaused) return modelPausedResult();
            if (!reset.ok) return fail(reset, 'Could not reset this session’s delegate model');
            return done('This session’s delegate model was reset. /delegate now follows your default, then the vendor default.');
          } catch (error) { return unreachable(error); }
        }
        if (!row) return Promise.resolve({ ok: false, message: 'Pick a model first.' });
        var data = {
          lane: String(row.data.lane || ''), model: String(row.data.model || ''), route_id: String(row.data.route_id || ''),
          identity_id: String(row.data.identity_id || ''), display: String(row.data.display || ''),
        };
        var shown = withEffort(data.display || data.model || 'Same as lead', data.lane === 'inherit' ? '' : effort);
        // The toast says which lane this SAVED pick belongs to. It never claims a native
        // /delegate call runs the new model immediately (a native selection that
        // conflicts with a known live pin). Whether the relaunch advice belongs in the toast is
        // derived here, in the view-guarded caller, from the session's APPLIED launch pick versus the
        // selection being saved — no new state: `pendingRelaunch` already compares the projection
        // (`session.meta.subagent_pick`) with a stored pick for the same shapes the detail pane uses.
        var savedPick = {
          lane: data.lane, model: data.model, route_id: data.route_id, identity_id: data.identity_id,
          display: data.display, source: 'session', effort: effort,
        };
        var nativeDefaultsPending = subagentLine(sessionSubagentPick(h.session(sessionId)), savedPick, agent, h.labelFor).pendingRelaunch;
        var laneNote = delegationPresentation.delegateApplyNote(data.lane, agent, effort, nativeDefaultsPending);
        // When this session lives on a box, the write was forwarded there and the toast
        // says so. A session with no box tag keeps today's byte-identical wording.
        var box = machineTagOf(h.session(sessionId), null);
        var boxName = box ? (box.name || box.id) : '';
        try {
          var res = await putPref(sessionId, scopeKey, data, effort, context, view, viewToken);
          if (!life.viewCurrent(view, viewToken) || res.privatePaused) return modelPausedResult();
          if (!res.ok) return fail(res, 'Could not save the delegate model');
          if (actionId !== 'session+default') return done('Delegate for this session: ' + shown + (boxName ? ' (saved on ' + boxName + ')' : '') + '. ' + laneNote);
          if (!life.viewCurrent(view, viewToken) || !await life.verify(context) || !life.viewCurrent(view, viewToken)) return modelPausedResult();
          var res2 = await putPref(sessionId, 'default:' + agent, data, effort, context, view, viewToken);
          if (!life.viewCurrent(view, viewToken) || res2.privatePaused) return modelPausedResult();
          if (!res2.ok) return fail(res2, 'Saved for this session, but ' + (boxName ? boxName + '’s ' : 'your ') + label + ' default was not saved');
          return done('Delegate: ' + shown + ' for this session and as ' + (boxName ? boxName + '’s ' : 'your ') + label + ' default. ' + laneNote);
        } catch (error) { return unreachable(error); }
      },
    };

    // Every switchable lead — Claude, Codex, OpenCode and the DeepSeek Harness — offers
    // the same role choice, so the heading and both tabs are exactly the shared shape. A dsh tab's
    // Delegate tab is routed-only and writes the SAME `session:<id>` pref through the
    // same action; the difference is the row SOURCE, not the write.
    return { title: 'Models for this ' + label + ' session', heading: ROLE_HEADING, tabs: [leadTab, delegateTab], view: view };
  }

  function disposeTabs(built, reason) {
    var life = privateModelLifetime();
    if (life && built && built.view) life.disposeView(built.view, reason || 'closed', false);
  }

  function open(sessionId, anchor, initialTab) {
    var h = host();
    var session = h.session(sessionId);
    var agent = session ? h.agentOf(session) : '';
    if (!AGENT_LABEL[agent] || !root.CtmModelPicker) return null;
    if (!SWITCHABLE_AGENTS[agent]) {
      // Gemini: the read-only native-model tab reads nothing private, so no view to bind.
      var readOnly = buildTabs(sessionId, agent);
      return root.CtmModelPicker.open({
        anchor: anchor,
        title: readOnly.title,
        tabsHeading: readOnly.heading,
        initialTab: 'lead',
        tabs: readOnly.tabs,
      });
    }
    var context = captureModelContext(sessionId, agent, h);
    if (!context) return null;
    var built = buildTabs(sessionId, agent, context);
    if (!built.view) return null;
    var life = privateModelLifetime();
    var handle = root.CtmModelPicker.open({
      anchor: anchor,
      title: built.title,
      tabsHeading: built.heading,
      // Every switchable picker (Claude, Codex, OpenCode, DeepSeek Harness) carries a Delegate tab
      // — so a `delegate` request lands on it; Gemini's read-only branch above always
      // lands on its tab.
      initialTab: initialTab === 'delegate' ? 'delegate' : 'lead',
      tabs: built.tabs,
      onClose: function(reason) { if (life) life.disposeView(built.view, reason); },
    });
    if (!handle || !life || !life.bindHandle(built.view, handle)) {
      if (life) life.disposeView(built.view);
      if (handle && typeof handle.close === 'function') handle.close('replaced');
      return null;
    }
    return handle;
  }

  var apiOut = {
    agentLabel: agentLabel,
    delegateDisplay: delegateDisplay,
    delegateTooltip: delegateTooltip,
    requestDecoration: requestDecoration,
    requestToast: requestToast,
    leadRouteLabel: leadRouteLabel,
    modelMatches: modelMatches,
    nativeModelChipDecoration: nativeModelChipDecoration,
    sessionModelChipView: sessionModelChipView,
    leadPresentation: leadPresentation,
    leadPresentationForSession: leadPresentationForSession,
    buildLeadRows: buildLeadRows,
    buildDelegateRows: buildDelegateRows,
    buildRoutedGroups: buildRoutedGroups,
    leadApplyBody: leadApplyBody,
    leadFooter: leadFooter,
    opencodeModeOf: opencodeModeOf,
    opencodeFooter: opencodeFooter,
    opencodeActionLabel: opencodeActionLabel,
    opencodeRowSublabel: opencodeRowSublabel,
    requestToast: requestToast,
    delegateDetailModel: delegateDetailModel,
    subagentLine: subagentLine,
    subagentReasonSentence: subagentReasonSentence,
    sessionSubagentPick: sessionSubagentPick,
    leadErrorMessage: leadErrorMessage,
    leadWireAgent: leadWireAgent,
    servableAgents: servableAgents,
    configureHost: configureHost,
    shortProvider: shortProvider,
    routeChipLabel: routeChipLabel,
    routeChip: routeChip,
    sameDelegatePick: sameDelegatePick,
    statusBadges: statusBadges,
    routeGone: routeGone,
    routeFacts: routeFacts,
    sameRoute: sameRoute,
    routePaneModel: routePaneModel,
    leadRoutedBadges: leadRoutedBadges,
    leadRouteCircuit: leadRouteCircuit,
    LEAD_OWNER_NOT_READY_NOTE: LEAD_OWNER_NOT_READY_NOTE,
    leadApplyRefusalMessage: leadApplyRefusalMessage,
    hiddenReasonFor: hiddenReasonFor,
    hiddenSummary: hiddenSummary,
    HIDDEN_REASON_LABELS: HIDDEN_REASON_LABELS,
    open: open,
    buildTabs: buildTabs,
    disposeTabs: disposeTabs,
    chipModel: chipModel,
    paintRequestNote: paintRequestNote,
    paintChipLabels: paintChipLabels,
    effortLabel: effortLabel, DSH_EFFORTS: DSH_EFFORTS,
    withEffort: withEffort,
    cancelRequest: cancelRequest,
    syncChip: syncChip,
    activate: activate,
    applyCreatedModelFields: applyCreatedModelFields,
    createRequestNote: createRequestNote,
    handleRequestFrame: handleRequestFrame,
    resetRequestCache: resetRequestCache,
    invalidateCatalog: invalidateCatalog,
    refreshDelegate: refreshDelegate,
    delegatePrefsChanged: delegatePrefsChanged,
    resetMachinesRegistryCache: resetMachinesRegistryCache,
    hasActiveRequest: hasActiveRequest,
  };
  if (typeof module === 'object' && module.exports) module.exports = apiOut;
  else root.CtmSessionModelPicker = apiOut;
})(typeof window !== 'undefined' ? window : this);

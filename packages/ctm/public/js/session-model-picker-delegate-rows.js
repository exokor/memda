/* ===================================================================
   CtmSessionModelPickerDelegateRows — the Delegate tab's ROW BUILDER, split out of
   session-model-picker.js.

   This file is a CLASSIC script loaded immediately BEFORE session-model-picker.js (public/index.html,
   public/m/index.html), which hands this module its own rules ONCE via configure() — the picker stays
   the one definition of every rule it owns (the badge rules, the route chip, the agent label, the
   routed-row servability mapping), and this module reads each one at call time through a thin local
   wrapper, so a picker-side change can never be shadowed by a stale copy here.

   It owns exactly what the Delegate tab's rows are, for every lead:
     * the routed-row scan (`buildRoutedGroups`) shared by the Delegate tab and the Lead tab's
       "Via gateway" groups, plus the per-route servability / refusal / translation helpers
       only that scan uses;
     * the bottom rung for a ROUTED-ONLY lead (dsh): `inheritLeadRow`;
     * `buildDelegateRows` itself (native rows + routed groups + the footer).
   Its callers are session-model-picker.js; the pure builders are also exported for node tests.
   =================================================================== */
(function(root) {
  'use strict';

  // The picker's own rules, handed over once (configure) and read at call time. Nothing here holds a
  // copy: `DEPS` is the only state, and each wrapper below is one indirection away from the picker.
  var DEPS = {};
  function configure(deps) { DEPS = deps || {}; }

  function statusBadges(data, prefs) { return DEPS.statusBadges(data, prefs); }
  function routeChip(item, route) { return DEPS.routeChip(item, route); }
  function agentLabel(agent) { return DEPS.agentLabel(agent); }
  function defaultLabelFor(modelId) { return DEPS.defaultLabelFor(modelId); }
  function leadWireAgent(agent) { return DEPS.leadWireAgent(agent); }
  function hiddenReasonFor(item, agent, providerById, servableAgents) { return DEPS.hiddenReasonFor(item, agent, providerById, servableAgents); }
  function hiddenSummary(byReason, agent) { return DEPS.hiddenSummary(byReason, agent); }
  function makerOrder() { return Array.isArray(DEPS.makerOrder) ? DEPS.makerOrder : []; }
  function inheritLeadLane() { return DEPS.inheritLeadLane; }
  function inheritLeadLabel() { return DEPS.inheritLeadLabel; }

  function makerKey(item) { return String(item.provider_type || item.provider_name || '').toLowerCase(); }
  function makerRank(key) { var order = makerOrder(); var i = order.indexOf(key); return i < 0 ? order.length : i; }

  // The servability test one route must pass: the provider exists in the catalog
  // is routable, and serves this lead agent. Shared by the preferred-route scan and the
  // pinned-route lookup so the two call sites can never disagree.
  function routeServable(route, agent, providerById, servableAgents) {
    var provider = providerById[String(route && route.provider_id)];
    if (!provider || provider.routable === false) return false;
    return servableAgents(provider).indexOf(agent) >= 0;
  }

  // The first route of a catalog model an agent can use: { route, servable }. `routeAllowed`
  // is applied BEFORE servability, so a refused route never wins the
  // preferred scan while the item's other routes still can.
  function pickServableRoute(item, agent, providerById, servableAgents, routeAllowed) {
    var routes = Array.isArray(item.routes) && item.routes.length ? item.routes : [{ provider_id: item.route_provider_id, model_id: item.model_id, provider_name: item.route_provider_name, connection_kind: item.route_connection_kind }];
    for (var i = 0; i < routes.length; i++) {
      if (routeAllowed && !routeAllowed(item, routes[i])) continue; // This route never runs natively for this agent
      if (routeServable(routes[i], agent, providerById, servableAgents)) return routes[i];
    }
    return null;
  }

  // A stored pick that names one of this item's routes wins over the preferred route, so the
  // row's chip, badges and data describe the route /delegate will actually use. Effective first
  // then the default rung; the route must still be servable by this agent.
  function pinnedRouteFor(item, prefs, agent, servableAgents, providerById, routeAllowed) {
    if (!prefs || !Array.isArray(item.routes)) return null;
    var ladder = Array.isArray(prefs.ladder) ? prefs.ladder : [];
    var defaultRung = ladder.filter(function(r) { return r.rung === 'default'; })[0];
    var candidates = [prefs.effective, defaultRung && defaultRung.value ? defaultRung.value : null];
    for (var c = 0; c < candidates.length; c++) {
      var candidate = candidates[c];
      if (!candidate || candidate.lane !== 'routed' || !candidate.route_id) continue;
      for (var i = 0; i < item.routes.length; i++) {
        var route = item.routes[i];
        if (String(route && route.provider_id) !== String(candidate.route_id)) continue;
        if (String(route.model_id || item.model_id) !== String(candidate.model)) continue;
        if (routeAllowed && !routeAllowed(item, route)) break; // the pinned route is -refused for this agent: this candidate is ignored
        if (!routeServable(route, agent, providerById, servableAgents)) break; // exists but not servable: this candidate is ignored
        return route;
      }
    }
    return null;
  }

  // A route that lacks this agent's native wire is translated, so its images become a note.
  // `upstream_apis` absent = unknown, never assumed native (so no caveat chip for a missing fact).
  function routeChatTranslate(provider, agent) {
    var apis = provider && Array.isArray(provider.upstream_apis) ? provider.upstream_apis : null;
    if (!apis) return false;
    return agent === 'codex' ? apis.indexOf('openai-responses') < 0 : apis.indexOf('anthropic-messages') < 0;
  }

  // True when every route of the item (or, for a route-less item, its own model_id) is
  // refused by `routeAllowed` — the per-route form of the old per-item skipItem, which read
  // `route.model_id || item.model_id` and dropped the whole item for a Claude lead's native
  // ids. Used only to decide the silent drop (never hidden-counted) when no route was picked.
  function allRoutesRefused(item, routeAllowed) {
    var routes = Array.isArray(item.routes) && item.routes.length ? item.routes : [null];
    for (var i = 0; i < routes.length; i++) {
      if (routeAllowed(item, routes[i])) return false; // this route's id runs non-natively
    }
    return true;
  }

  // The routed half of a tab — servable catalog items grouped by maker, one row each.
  // Shared by the Delegate tab (its native rows come first) and the Lead tab's "Via gateway"
  // groups, so the two can never disagree about what a route row is.
  // groupLabel(makerLabel) the group's label
  // makeRow(item, route, routedData) the row; routedData is the shared routed shape
  // routeAllowed(item, route) false = this ROUTE is dropped; an
  // item with no allowed servable route is dropped silently
  // NOT counted hidden — exactly the old skipItem semantics
  // Returns { groups, shown, hidden, hiddenByReason }.
  function buildRoutedGroups(input) {
    // Routed workers for an OpenCode lead run on the claude-code harness, so a route is
    // servable/translated/hidden-counted for `claude` — no catalog provider serves `opencode`.
    // Claude/Codex leads map to themselves and are unchanged.
    var agent = leadWireAgent(input.agent);
    var catalog = input.catalog;
    var prefs = input.prefs || {};
    var servableAgents = input.servableAgents || function() { return []; };
    var makeRow = input.makeRow || function() { return null; };
    var routeAllowed = input.routeAllowed; // absent = allow every route
    var groupLabel = input.groupLabel || function(label) { return label; };
    var providerById = {};
    (catalog.providers || []).forEach(function(p) { if (p && p.id != null) providerById[String(p.id)] = p; });
    var byMaker = {};
    var hiddenByReason = {};
    var hidden = 0;
    var shown = 0;
    (catalog.items || []).forEach(function(item) {
      if (!item || item.enabled === false || item.enabled === 0 || item.selectable === false) return;
      if (item.coding_capable === false && item.coding_reason !== 'tools_unverified') return;
      // The chip is the route this row will PUT — a stored pick naming one of the
      // item's routes wins over the preferred route; everything else falls back to it.
      // Both scans skip routes the caller refuses, so a `claude-*` route never wins
      // the preferred slot while the item's Bedrock / Vertex routes still can.
      var route = pinnedRouteFor(item, prefs, agent, servableAgents, providerById, routeAllowed)
        || pickServableRoute(item, agent, providerById, servableAgents, routeAllowed);
      if (!route) {
        // (old skipItem): when EVERY route of this item is refused for this agent (a Claude
        // lead's `claude-*` ids, a Codex lead's native ids), the model runs natively — dropped
        // silently, never hidden-counted. `routeAllowed(item, null)` reproduces the old
        // skipItem(item, null) id derivation (`item.model_id`) for an item with no routes.
        // Without a routeAllowed filter (the Delegate tab), every no-route item stays
        // hidden-counted exactly as before.
        if (!routeAllowed || !allRoutesRefused(item, routeAllowed)) {
          var reason = hiddenReasonFor(item, agent, providerById, servableAgents);
          hiddenByReason[reason] = (hiddenByReason[reason] || 0) + 1;
          hidden += 1;
        }
        return;
      }
      shown += 1;
      var key = makerKey(item);
      // Per-route usability and the image caveat, aligned index-for-index with
      // `routes`. `routeAllowed` and `servableAgents` exist only here, so the route pane reads
      // them from the row instead of recomputing them from the catalog.
      var routesArr = Array.isArray(item.routes) ? item.routes : [route];
      var routed = {
        lane: 'routed', model: String(route.model_id || item.model_id || ''), route_id: String(route.provider_id || ''),
        identity_id: String(item.identity_id || ''), display: String(item.identity_display_name || item.display_name || item.model_id || ''),
        routes: routesArr,
        route_count: Number(item.route_count || 0),
        context_window: item.context_window == null ? null : item.context_window,
        chat_translate: routeChatTranslate(providerById[String(route.provider_id)], agent),
        route_meta: routesArr.map(function(r) {
          return {
            usable: (!routeAllowed || routeAllowed(item, r)) && routeServable(r, agent, providerById, servableAgents),
            chat_translate: routeChatTranslate(providerById[String(r && r.provider_id)], agent),
          };
        }),
      };
      (byMaker[key] = byMaker[key] || { label: item.provider_name || key, key: key, rows: [] }).rows.push(makeRow(item, route, routed));
    });
    var groups = [];
    Object.keys(byMaker).sort(function(a, b) { return makerRank(a) - makerRank(b) || (a < b ? -1 : 1); }).forEach(function(k) {
      var group = byMaker[k];
      group.rows.sort(function(a, b) { return a.label.localeCompare(b.label); });
      groups.push({ id: 'routed:' + k, label: groupLabel(group.label), rows: group.rows });
    });
    return { groups: groups, shown: shown, hidden: hidden, hiddenByReason: hiddenByReason };
  }

  // The Delegate tab's own description of the bottom rung for a ROUTED-ONLY lead (dsh): the lead's
  // OWN live routed pair, resolved server-side. It is a STATEMENT, never a write target -- the pref
  // store's lanes are native/routed/inherit, so `inherit-lead` names nothing storable; clearing this
  // session's pick is how a user goes back to it, which is why the row carries `disabled`.
  function inheritLeadRow(prefs, labelFor) {
    var data = { lane: inheritLeadLane(), model: '', route_id: '', identity_id: '', display: inheritLeadLabel() };
    var current = DEPS.sameDelegatePick(data, prefs && prefs.effective);
    return {
      key: 'n:' + inheritLeadLane(),
      label: inheritLeadLabel(),
      sublabel: 'A routed worker on this tab’s own route and model (nothing stored)',
      badges: statusBadges(data, prefs),
      current: current,
      ariaCurrent: current,
      search: inheritLeadLabel(),
      disabled: { reason: 'Nothing stored: a DeepSeek Harness worker runs on this tab’s own route and model. Clear this session’s pick to go back to it.' },
      data: data,
    };
  }

  // Delegate tab rows. `native` = the lead options rows (aliases / Codex list); `prefs` = the
  // GET /api/models/delegate-prefs answer (for the vendor-default badge); `catalog` = { items, providers }
  // from the shared coding-catalog loader (loadCatalog) or null (routed group then says why it is missing).
  // `routedOnly: true` drops the native group entirely: no native row and no vendor
  // literal is offered, because CTM cannot pin a dsh lead's sub-agent model -- its workers are ordinary
  // routed claude/codex ones, so a route is servable for it when it can run EITHER worker harness
  // (the Models tab's `_delegatedWorkerServableAgents(provider).length > 0` rule).
  function buildDelegateRows(input) {
    var agent = input.agent;
    var routedOnly = !!input.routedOnly;
    var prefs = input.prefs || {};
    var effective = prefs.effective || null;
    var ladder = Array.isArray(prefs.ladder) ? prefs.ladder : [];
    var vendorRung = ladder.filter(function(r) { return r.rung === 'vendor'; })[0];
    var vendorModel = vendorRung && vendorRung.value ? String(vendorRung.value.model || '') : '';
    var labelFor = input.labelFor || defaultLabelFor;
    var isCurrent = function(lane, model, routeId) {
      if (!effective) return false;
      if (lane === 'inherit') return effective.lane === 'inherit';
      return DEPS.sameDelegatePick({ lane: lane, model: model, route_id: routeId }, effective);
    };

    var native = [{
      key: 'n:inherit',
      label: 'Same as lead',
      sublabel: input.leadLabel ? 'The subagent uses the lead’s model (' + input.leadLabel + ')' : 'The subagent uses the lead’s model',
      badges: [{ text: 'Native', tone: 'kind' }].concat(statusBadges({ lane: 'inherit', model: '' }, prefs)),
      current: isCurrent('inherit'),
      ariaCurrent: isCurrent('inherit'),
      data: { lane: 'inherit', model: '', route_id: '', identity_id: '', display: 'Same as lead' },
    }];
    var seenNative = {};
    var nativeRows = (routedOnly ? [] : (input.nativeRows || [])).slice();
    if (!routedOnly && vendorModel && !nativeRows.some(function(r) { return r.value === vendorModel; })) {
      nativeRows.unshift({ value: vendorModel, label: labelFor(vendorModel), kind: 'model' });
    }
    nativeRows.forEach(function(r) {
      if (seenNative[r.value]) return;
      seenNative[r.value] = true;
      var nativeData = { lane: 'native', model: r.value, route_id: '', identity_id: '', display: r.label || r.value };
      var current = isCurrent('native', r.value);
      native.push({
        key: 'n:' + r.value,
        label: r.label || r.value,
        sublabel: r.sublabel && r.sublabel !== r.label ? r.sublabel : '',
        badges: [{ text: 'Native', tone: 'kind' }].concat(statusBadges(nativeData, prefs)),
        current: current,
        ariaCurrent: current,
        search: [r.label, r.value, r.sublabel].filter(Boolean).join(' '),
        data: nativeData,
      });
    });
    // (Delegate): the CLI default row sits right after "Same as lead" and is badged.
    if (!routedOnly && input.cliDefault && input.cliDefault.value != null) {
      var cliValue = String(input.cliDefault.value);
      var at = -1;
      for (var n = 1; n < native.length; n++) { if (String(native[n].data.model) === cliValue) { at = n; break; } }
      if (at > 0) {
        var moved = native.splice(at, 1)[0];
        moved.badges.splice(1, 0, { text: agent === 'codex' ? 'Codex default' : 'Claude Code default', tone: 'ok' });
        native.splice(1, 0, moved);
      }
    }
    var groups = routedOnly
      ? [{ id: 'default', label: 'This tab’s own model', rows: [inheritLeadRow(prefs, labelFor)] }]
      : [{ id: 'native', label: 'Native subagent (inside this ' + agentLabel(agent) + ' session)', rows: native }];

    // A routed-only lead's worker is an ordinary claude/codex one -- the route decides which --
    // so servability is asked of the LEAD's own worker list and any non-empty answer is the row.
    var askServable = input.servableAgents;
    var servableFor = routedOnly
      ? function(provider) { return askServable && askServable(provider).length ? [agent] : []; }
      : askServable;

    var footerParts = [];
    var catalog = input.catalog;
    if (!catalog) {
      footerParts.push('Routed worker models unavailable' + (input.catalogError ? ' (' + input.catalogError + ')' : ''));
    } else {
      // The delegate row data stays exactly today's shape (lane/model/route_id/identity_id/display/
      // routes/route_count): the shared routed builder adds context_window/chat_translate for the
      // Lead tab, which this lane does not carry.
      var built = buildRoutedGroups({
        agent: agent, catalog: catalog, prefs: prefs, servableAgents: servableFor,
        groupLabel: function(label) { return 'Routed worker · ' + label; },
        makeRow: function(item, route, routed) {
          var data = {
            lane: 'routed', model: routed.model, route_id: routed.route_id,
            identity_id: routed.identity_id, display: routed.display,
            routes: routed.routes, route_count: routed.route_count,
            route_meta: routed.route_meta,
          };
          var current = isCurrent('routed', data.model, data.route_id);
          return {
            key: 'r:' + (item.catalog_id || item.id || data.route_id + '|' + data.model),
            label: data.display,
            badges: [routeChip(item, route)].concat(statusBadges(data, prefs)),
            current: current,
            ariaCurrent: current,
            search: [data.display, data.model, item.provider_name, route.provider_name, item.identity_id].filter(Boolean).join(' '),
            data: data,
          };
        },
      });
      built.groups.forEach(function(g) { groups.push(g); });
      // The hidden counts speak for the WORKER harness (`claude` for an OpenCode lead), the
      // same agent buildRoutedGroups filtered by — never "not for OpenCode" for a row no provider serves.
      footerParts.push(built.shown + ' routed worker model' + (built.shown === 1 ? '' : 's')
        + (built.hidden > 0 ? ' · ' + hiddenSummary(built.hiddenByReason, leadWireAgent(agent)) : ''));
    }
    return { groups: groups, footer: footerParts.join(' · '), emptyMessage: 'Nothing to show', noMatchMessage: 'No matching models' };
  }

  var api = {
    configure: configure,
    makerKey: makerKey,
    makerRank: makerRank,
    routeServable: routeServable,
    pickServableRoute: pickServableRoute,
    pinnedRouteFor: pinnedRouteFor,
    routeChatTranslate: routeChatTranslate,
    allRoutesRefused: allRoutesRefused,
    buildRoutedGroups: buildRoutedGroups,
    inheritLeadRow: inheritLeadRow,
    buildDelegateRows: buildDelegateRows,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CtmSessionModelPickerDelegateRows = api;
})(typeof window !== 'undefined' ? window : this);

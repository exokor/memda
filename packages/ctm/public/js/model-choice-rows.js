/* public/js/model-choice-rows.js — CtmModelChoiceRows. The ONE row builder for a
 * "pick a model for a purpose" surface: it turns the
 * coding-catalog `?purpose=…` items into CtmModelPicker rows, and the same
 * item into the route list its detail pane draws.
 *
 * Why it exists: one row per MODEL IDENTITY (grouped by maker), with the engine's verdict
 * per route — the preferred route, the ones it excluded and why, the ones it offers. Every surface
 * that used to build a capped <option> list of `provider · model_id` builds these rows instead,
 * so the session picker, the phone sheet and the settings fields cannot drift apart.
 *
 * Shape: a classic script — no ES modules, no bundler, no dependency, no DOM, no network, no clock.
 * It publishes `window.CtmModelChoiceRows` in the browser and `module.exports` under Node (tests),
 * the same UMD idiom public/js/model-search.js uses.
 *
 * Public surface:
 *   buildChoiceGroups(items, { purpose, value, empty }) -> { groups }
 *     items:  the catalog items of one purpose walk; each carries the identity-grouped model
 *             (display_name, identity_id, model_id, provider_type/provider_name, routes[]) and the
 *             engine's `choice` block ({ purpose, servable, chosen, excluded, offers, reason? }).
 *     value:  the current ModelChoice ({ identity_id, route: 'auto' | registry_id }) or null.
 *     empty:  { label } — an extra "none of these" row at the top of the Current group; choosing
 *             it means "no choice" (the surface's own default applies).
 *     -> groups for CtmModelPicker.open's loadRows: the `current` group first, then one group per
 *        maker in first-appearance order.
 *     (Also accepts the positional spelling buildChoiceGroups(items, purpose, value).)
 *   routeRowsFor(item) -> [{ key: 'auto', label, chosen } | { registry_id, label, state }]
 *     state is 'chosen' | 'excluded:<reason>' | 'available' — the engine's own vocabulary, so the
 *     detail pane never re-derives a verdict.
 *   reasonWords(code) -> the human words for an excluded/unservable reason code (the shared
 *     HIDDEN_REASON_LABELS table when the page has it, else the raw code).
 *   displayNameFor(item) / routeFor(item, registryId) / chosenRouteFor(item) / identityOf(item)
 *     — the small read-through helpers a field's button text needs between catalog loads.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CtmModelChoiceRows = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const EMPTY_KEY = '__empty__';
  const CURRENT_GROUP_ID = 'current';
  const NO_REASON = 'not available for this purpose';

  function text(value) { return value == null ? '' : String(value); }

  // Whichever module global the page published `name` on, in load order: the realm itself first
  // (the <script src> path), then `window` when it is a different object.
  function globalCarrier(name) {
    if (typeof globalThis !== 'undefined' && globalThis && globalThis[name]) return globalThis[name];
    if (typeof window !== 'undefined' && window && window[name]) return window[name];
    return null;
  }

  // ---------- reasons ----------
  // The words are the catalogue's own (public/js/coding-session-model-presentation.js
  // createDelegateRoutePresentation(...).HIDDEN_REASON_LABELS): one table, read at call time off
  // whichever module global the page published it on — session-model-picker.js re-exports it as
  // CtmSessionModelPicker.HIDDEN_REASON_LABELS. A page that exposes neither gets the raw code.
  function reasonTable() {
    const carriers = ['CtmSessionModelPicker', 'CTMCodingModelPresentation', 'CtmCodingSessionModelPresentation'];
    for (let c = 0; c < carriers.length; c++) {
      const api = globalCarrier(carriers[c]);
      if (api && api.HIDDEN_REASON_LABELS) return api.HIDDEN_REASON_LABELS;
    }
    return null;
  }

  // ---------- the route chip label ----------
  // A route is named the way the session LEAD/DELEGATE dialog names its route chip — never by the
  // raw provider or registry id. That wording is createDelegateRoutePresentation(...).routeChipLabel
  // in public/js/coding-session-model-presentation.js:1004-1019, published as
  // `CTMCodingModelPresentation` (public/index.html:2615, before this file at :2627) and re-exported
  // by public/js/session-model-picker.js as `CtmSessionModelPicker.routeChipLabel`
  // (session-model-picker.js:57, :2650). Read-only: those files are never edited here. A realm that
  // carries neither global gets mirroredRouteChipLabel below — the same rule, kept a second time
  // because browser code cannot require the module; a test pins the two against each other.
  function pageRouteChipLabel() {
    const picker = globalCarrier('CtmSessionModelPicker');
    if (picker && typeof picker.routeChipLabel === 'function') return picker.routeChipLabel;
    const presentation = globalCarrier('CTMCodingModelPresentation');
    if (presentation && typeof presentation.createDelegateRoutePresentation === 'function') {
      const built = presentation.createDelegateRoutePresentation(function(agent) { return text(agent); });
      if (built && typeof built.routeChipLabel === 'function') return built.routeChipLabel;
    }
    return null;
  }

  // Mirrored from coding-session-model-presentation.js:1004-1019: 'portkey-example-route' -> 'example-route',
  // 'zai-default' -> 'zai', then truncated to 24 characters — prefixed 'Portkey · ' / 'Direct · ' by
  // the route's own connection_kind.
  function shortProviderId(providerId) {
    let id = text(providerId);
    if (id.indexOf('portkey-') === 0) id = id.slice('portkey-'.length);
    if (/-default$/.test(id)) id = id.slice(0, -'-default'.length);
    else if (/-auto$/.test(id)) id = id.slice(0, -'-auto'.length);
    if (id.length > 24) id = id.slice(0, 23) + '…';
    return id;
  }

  function mirroredRouteChipLabel(route) {
    return (route && route.connection_kind === 'portkey' ? 'Portkey · ' : 'Direct · ') + shortProviderId(route && route.provider_id);
  }

  function routeChipLabelOf(route) {
    const fromPage = pageRouteChipLabel();
    return fromPage ? text(fromPage(route)) : mirroredRouteChipLabel(route);
  }

  function reasonWords(code) {
    const raw = text(code);
    const labels = reasonTable();
    return (labels && labels[raw]) || raw;
  }

  // ---------- item facts ----------
  function identityOf(item) { return text(item && item.identity_id); }

  function rowKeyOf(item) { return identityOf(item) || text(item && (item.id || item.catalog_id || item.model_id)); }

  function displayNameFor(item) {
    return text(item && (item.display_name || item.identity_display_name || item.model_id));
  }

  // The maker key/label rule the session picker already uses (session-model-picker.js makerKey):
  // an item's provider_type is its maker slug, its provider_name is the maker's display name.
  function makerKeyOf(item) {
    return text(item && (item.maker || item.provider_type || item.provider_name)).toLowerCase();
  }
  function makerLabelOf(item, key) {
    return text(item && (item.provider_name || item.maker_label || item.maker_display)) || key || 'Other';
  }

  function routesOf(item) { return item && Array.isArray(item.routes) ? item.routes : []; }

  function routeRegistryId(route) { return text(route && (route.registry_id || route.registryId || route.id)); }

  function routeFor(item, registryId) {
    const id = text(registryId);
    if (!id) return null;
    const routes = routesOf(item);
    for (let i = 0; i < routes.length; i++) if (routeRegistryId(routes[i]) === id) return routes[i];
    return null;
  }

  // The chosen block is { registry_id, route, model, reason } — every verdict the engine hands
  // over carries all three (packages/agent/llm/route-rank.js:371, llm/model-choice.js:132-136). Which route
  // row it names is that row's registry identity: the route's own `registry_id` when the payload
  // carries one, else the pair the identity is composed from, `${provider_id}:${model_id}`
  // (packages/shared/test-fixtures/coding-catalog-routed-item.json: preferred_registry_id is exactly
  // route.provider_id + ':' + route.model_id).
  //
  // A public catalogue route deliberately carries NO registry_id of its own — memda's
  // publicSessionRoute publishes only model_id, display_name, provider_id, provider_name,
  // connection_kind, source, has_key and reasoning_levels
  // (packages/agent/llm/model-catalog/parts/02-display-name.js:285-300) — and one identity can hold two
  // routes on ONE provider (Claude Haiku 4.5: claude-haiku-4-5 and claude-haiku-4-5-20251001 behind
  // the same gateway), so joining on the provider id alone marked BOTH of them chosen. The pair is
  // the same join lib/coding-catalog-route.js makes for a routed lead, for the same reason: there is
  // "deliberately NO fallback" to the item's own model id, or to any other route of the item.
  function routeMatchesChosen(route, chosen) {
    if (!route || !chosen) return false;
    const id = routeRegistryId(route);
    if (id && chosen.registry_id) return id === text(chosen.registry_id);
    return text(route.provider_id) === text(chosen.route) && text(route.model_id) === text(chosen.model);
  }

  // The route the engine chose: by the registry id the verdict names when the walk carries it, else
  // by the provider/model pair (the same rule routeMatchesChosen joins with — a route that names no
  // registry_id must still resolve, or the sublabel falls back to a raw id).
  function chosenRouteFor(item) {
    const choice = item && item.choice;
    const chosen = choice && choice.chosen;
    if (!chosen) return null;
    const byRegistryId = chosen.registry_id ? routeFor(item, chosen.registry_id) : null;
    return byRegistryId || routesOf(item).filter((route) => routeMatchesChosen(route, chosen))[0] || null;
  }

  function choiceOf(item) { return (item && item.choice) || null; }

  function providerNameOf(route) { return text(route && route.provider_name); }

  function routeCountOf(item) {
    const count = item && item.route_count;
    if (typeof count === 'number' && count > 0) return count;
    return routesOf(item).length;
  }

  // ---------- the current choice ----------
  function isPinned(value) { return !!(value && value.route && value.route !== 'auto'); }

  function normalizeValue(value) {
    if (!value || typeof value !== 'object') return null;
    const identity = identityOf(value);
    if (!identity) return null;
    return { identity_id: identity, route: isPinned(value) ? text(value.route) : 'auto' };
  }

  function isSelected(item, value) {
    return !!(value && identityOf(item) && identityOf(item) === text(value.identity_id));
  }

  function itemFor(items, identityId) {
    const id = text(identityId);
    if (!id) return null;
    for (let i = 0; i < (items || []).length; i++) if (identityOf(items[i]) === id) return items[i];
    return null;
  }

  // ---------- rows ----------
  // "Auto · Portkey · int-…-modal" — what the engine picks on its own — or, for a pinned value,
  // "<route chip> (pinned)": the two states, in the row the person is looking at. The
  // route is worded by the dialog's own route chip (routeChipLabelOf), never by the raw provider or
  // registry id the catalogue happens to carry. A route the walk does not carry falls back to the
  // stored registry id, exactly as session-model-picker.js:1686 does.
  function sublabelFor(item, value) {
    if (isSelected(item, value) && isPinned(value)) {
      const pinned = routeFor(item, value.route);
      return (pinned ? routeChipLabelOf(pinned) : text(value.route)) + ' (pinned)';
    }
    const choice = choiceOf(item);
    const chosen = choice && choice.chosen;
    if (!chosen) return '';
    const route = chosenRouteFor(item);
    const label = route ? routeChipLabelOf(route) : text(chosen.route);
    return label ? 'Auto · ' + label : 'Auto';
  }

  function searchTextOf(item) {
    const parts = [displayNameFor(item), item && item.model_id];
    const routes = routesOf(item);
    for (let i = 0; i < routes.length; i++) {
      parts.push(providerNameOf(routes[i]), routes[i] && routes[i].model_id);
    }
    return parts.filter(Boolean).join(' ');
  }

  function badgesFor(item, value) {
    const badges = [];
    if (isSelected(item, value)) badges.push({ text: 'Selected', tone: 'accent' });
    const count = routeCountOf(item);
    if (count > 1) badges.push({ text: count + ' routes', tone: 'count' });
    return badges;
  }

  // An identity no route can serve for this purpose is LISTED, disabled, with its reason —
  // never silently dropped.
  function unservableReason(item) {
    const choice = choiceOf(item);
    if (!choice) return NO_REASON;
    const excluded = Array.isArray(choice.excluded) ? choice.excluded : [];
    const code = choice.reason || (excluded.length ? excluded[0].reason : '');
    return code ? reasonWords(code) : NO_REASON;
  }

  function rowFor(item, value) {
    const row = {
      key: rowKeyOf(item),
      label: displayNameFor(item),
      sublabel: sublabelFor(item, value),
      search: searchTextOf(item),
      badges: badgesFor(item, value),
      data: { item: item },
    };
    const choice = choiceOf(item);
    if (choice && choice.servable === false) row.disabled = { reason: unservableReason(item) };
    return row;
  }

  // ---------- groups ----------
  function buildChoiceGroups(items, opts, valueArg) {
    // Spells this buildChoiceGroups(items, purpose, value); the alternative form spells the same call
    // with one options object. Both are accepted so either caller keeps working.
    const options = opts && typeof opts === 'object' ? opts : { purpose: opts, value: valueArg };
    const value = normalizeValue(options.value);
    const list = Array.isArray(items) ? items : [];
    const groups = [];

    const currentRows = [];
    if (options.empty) currentRows.push({ key: EMPTY_KEY, label: text(options.empty.label) || 'None', data: { item: null }, current: !value });
    const currentItem = value ? itemFor(list, value.identity_id) : null;
    if (currentItem) {
      const row = rowFor(currentItem, value);
      row.current = true;
      currentRows.push(row);
    }
    if (currentRows.length) groups.push({ id: CURRENT_GROUP_ID, label: 'Current', rows: currentRows });

    const byMaker = new Map();
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item) continue;
      const key = makerKeyOf(item);
      if (!byMaker.has(key)) byMaker.set(key, { id: 'maker:' + (key || 'other'), label: makerLabelOf(item, key), rows: [], keys: new Set() });
      const group = byMaker.get(key);
      const row = rowFor(item, value);
      if (group.keys.has(row.key)) continue; // one row per model identity
      group.keys.add(row.key);
      group.rows.push(row);
    }
    byMaker.forEach((group) => groups.push({ id: group.id, label: group.label, rows: group.rows }));

    return { groups: groups };
  }

  // ---------- the detail pane's route list ----------
  // One entry per route, plus the leading "Auto (engine picks)" row. `state` is the engine's own
  // verdict: 'chosen' (the route /delegate would run), 'excluded:<reason>' (ranked out, with the
  // ranker's reason code) or 'available'. reasonWords() words that code for display.
  function excludedFor(item, route) {
    const choice = choiceOf(item);
    const list = choice && Array.isArray(choice.excluded) ? choice.excluded : [];
    const id = routeRegistryId(route);
    for (let i = 0; i < list.length; i++) {
      const entry = list[i] || {};
      if (id && text(entry.registry_id) === id) return entry;
    }
    return null;
  }

  function routeRowsFor(item) {
    const choice = choiceOf(item);
    const chosen = choice && choice.chosen ? choice.chosen : null;
    const chosenRoute = chosenRouteFor(item);
    const rows = [{
      key: 'auto',
      label: 'Auto (engine picks)',
      // Wording: the route the engine would run is named by its chip label, never by the raw
      // provider name or id the catalogue carries. A verdict naming no route at all keeps its id.
      chosen: chosenRoute ? routeChipLabelOf(chosenRoute) : (chosen ? text(chosen.route) : null),
    }];
    const routes = routesOf(item);
    for (let i = 0; i < routes.length; i++) {
      const route = routes[i] || {};
      const registryId = routeRegistryId(route);
      let state = 'available';
      if (routeMatchesChosen(route, chosen)) state = 'chosen';
      else {
        const excluded = excludedFor(item, route);
        if (excluded) state = 'excluded:' + text(excluded.reason);
      }
      rows.push({
        registry_id: registryId || text(route.provider_id),
        // The route chip's own wording (its label) + the model it runs, never the raw
        // integration name the catalogue carries ("ANTHROPIC_API_KEY · claude-haiku-4-5").
        label: [routeChipLabelOf(route), text(route.model_id || (item && item.model_id))].filter(Boolean).join(' · '),
        state: state,
      });
    }
    return rows;
  }

  return {
    EMPTY_KEY,
    CURRENT_GROUP_ID,
    buildChoiceGroups,
    routeRowsFor,
    // The route-chip wording a field's own button/title needs between rows: the page's
    // routeChipLabel when it is on the page, the identical mirror otherwise.
    routeChipLabelOf,
    reasonWords,
    identityOf,
    displayNameFor,
    routeFor,
    chosenRouteFor,
  };
});

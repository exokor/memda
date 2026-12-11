'use strict';

// The New Session agent grid, extracted
// VERBATIM out of index.html's inline script — that file is at its file-size ceiling
// (lint/file-size.config.json) and the extraction needs the offset. It carries the additions:
//
//   * the DeepSeek Harness card (agent id `dsh`, between `gemini:` and `shell:`), whose icon is the
//     same brand mark the sidebar/tab rows use (providerIconSvg('dsh') → the DeepSeek whale);
//   * A Model
//     FIELD shown only while the dsh card is chosen — `CtmModelPicker.field` with purpose
//     `delegate:dsh`, the ONE widget every model choice uses (no <select> lists models).
//     Its rows are the paged coding-catalog items for that purpose, so servability is the
//     engine's own `item.choice` — never a private `upstream_apis` scan here (that check is
//     deleted). The empty row is "Auto (DeepSeek on Portkey)" (no `routeAlias`, the server picks
//     the default); `dshRoutePick()` still answers the create payload's `{routeAlias, model}`.
//     The main lane words that empty "Auto" row
//     after the user's own delegate pick ("Auto (your delegate pick: <model>)") when one will
//     resolve, read from the existing /api/models/delegate-prefs endpoint — the field's UI, main's
//     default underpinning it;
//   * The card is disabled ONLY when the picked machine's own registry row says the
//     box does not have the harness (`agentPresence.dsh === false`). Unknown (null / missing) leaves
//     the card enabled — the box answers for itself, and the server refuses a forwarded dsh create
//     with `machine_agent_not_installed` on an explicit "no";
//   * The MCP server selector is ENABLED for dsh like every other agent — the
//     session's profile is forwarded on `session/new`/`session/resume`.
//
// The card table and the availability helper are the index.html originals, unchanged except for the
// new dsh row; `providerIconSvg`, `_selectAgentCard` and `state` stay in the inline script and are
// reached through the global object (the repo's hoist-safe client-globals contract).
//
// The default-selection rule and the inline
// "this card will not run here" reason — plus the create-refusal message index.html's websocket
// `error` case shows — live in public/js/new-session-agent-availability.js, so this factory stays
// inside its own-lines budget. The seam is `_availability(agents, remote)` below: this file keeps the
// host primitives (agentAvailability / _agentDisabledInSettings / _dshMissingOnMachine) because three
// shipped test files evaluate it alone, and hands them over as one env per render.
//
//@provides: NewSessionAgentGrid
//@needs: providerIconSvg, _selectAgentCard, _nsOnMcpProfileChange, NewSessionAgentAvailability, LeadDefaultModelUi

(function (root) {
  var DSH_AGENT = 'dsh';
  var DSH_CARD_ID = 'dsh:';
  var DEFAULT_OPTION_LABEL = 'Auto (DeepSeek on Portkey)';
  // The purpose whose ranker options the catalog's `choice` block is computed with ({agent:
  // 'dsh', requireServable: true} — the same opts the delegate resolver passes).
  var DSH_PURPOSE = 'delegate:dsh';

  // Agent card definitions. The `agent` key drives providerIconSvg() so the
  // card icon renders the SAME brand mark that appears in the session-list
  // sidebar and tab header — agent identity is one visual vocabulary across
  // the whole UI. Single-letter fallbacks ('$', '>') stay for `shell` and
  // `custom`, which aren't LLM-branded surfaces.
  var AGENT_DEFS = [
    { id: 'claude:', name: 'Claude Code', sub: 'Anthropic', color: '#D97757', agent: 'claude', detect: 'claude' },
    { id: 'codex:',  name: 'Codex', sub: 'OpenAI', color: '#22c55e', agent: 'codex', detect: 'codex' },
    { id: 'opencode:', name: 'OpenCode', sub: 'GLM 5.2', color: '#e0af68', agent: 'opencode', detect: 'opencode' },
    { id: 'memda:',  name: 'Memda', sub: 'Smart routing', color: '#f59e0b', agent: 'memda', detect: null },
    { id: 'cursor:', name: 'Cursor', sub: 'Anysphere', color: '#111827', accent: '#7aa2f7', agent: 'cursor', detect: 'cursor-agent' },
    { id: 'gemini:', name: 'Gemini CLI', sub: 'Google', color: '#3b82f6', agent: 'gemini', detect: 'gemini' },
    // DeepSeek Harness sits between Gemini CLI and Shell. It is a conv-only ACP agent
    // (no CLI surface), so it is never PATH-detected; it is gated per MACHINE instead (a
    // box whose own registry row says `agentPresence.dsh === false` greys the card out).
    { id: 'dsh:', name: 'DeepSeek Harness', sub: 'DeepSeek', color: '#4D6BFE', agent: 'dsh', detect: null },
    { id: 'shell:',  name: 'Shell', sub: 'Terminal', color: '#6b7280', icon: '$', detect: null },
  ];

  var _agents = undefined;   // last /api/models/available-agents payload (undefined = not loaded yet)
  var _dshItems = null;      // the purpose walk's catalog items (each carrying the engine's `choice`), or null
  var _dshLoading = null;    // the in-flight walk, so re-selecting dsh never starts a second one
  var _dshPick = null;       // the create payload's `{routeAlias, model}` (null = the server's own default)
  var _dshField = null;      // the CtmModelPicker.field handle (null when the picker is not on this page)
  // The field's empty ("Auto") row label object, shared with the mounted field so a landed
  // delegate pick repaints the button text (the field reads `spec.empty.label` at paint time).
  var _dshEmpty = { label: DEFAULT_OPTION_LABEL };
  var _delegatePickLabel = '';   // the display of the delegate pick the server will resolve ('' = none read yet)
  var _delegatePickState = 'idle';
  var _delegatePickInflight = null;
  // True once the operator clicks a card since the last open() — their own choice is never replaced.
  var _userPicked = false;
  var _wrapped = false;

  function _doc() {
    return root && root.document ? root.document : null;
  }

  function _el(id) {
    var doc = _doc();
    return doc ? doc.getElementById(id) : null;
  }

  // A box is selected in the machine grid ('' = This Mac).
  function _remoteMachineSelected() {
    var hidden = _el('ns-machine');
    return !!(hidden && String(hidden.value || '').trim());
  }

  // The picked machine's registry row. The new-session machine picker (js/core/session-commands.js)
  // already fetches GET /api/machines and keeps the rows in its module state, so the card reads THAT
  // cache — no second fetch, and the two views can never disagree about a box. The binding is a
  // top-level `const` in a classic script, so it is reached by its bare name under a guarded typeof
  // (a `const` is never a window property), and only from CALL time — never at module-eval time.
  function _machineRows() {
    try {
      var picker = (typeof _nsMachineState !== 'undefined') ? _nsMachineState : null;
      return picker && Array.isArray(picker.machines) ? picker.machines : [];
    } catch (_) {
      return []; // expected: the picker module is not on this page — no rows, no per-machine verdict
    }
  }

  function _selectedMachineRow() {
    var hidden = _el('ns-machine');
    var id = hidden ? String(hidden.value || '').trim() : '';
    if (!id) return null;
    var rows = _machineRows();
    for (var i = 0; i < rows.length; i += 1) {
      if (rows[i] && String(rows[i].instanceId || '') === id) return rows[i];
    }
    return null;
  }

  function _selectedMachineName() {
    var row = _selectedMachineRow();
    if (!row) return 'this machine';
    var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
    return String(lib ? lib.nameOf(row, lib.ANOTHER) : (row.displayName || 'this machine'));
  }

  // Dsh is disabled on a remote machine ONLY when that machine's own row says it does
  // not have the harness. Unknown (null / no row / a hub that never read the box) keeps the card
  // enabled and selectable: the box is then asked for itself, and its refusal is the authority
  // ("Unknown != Dead" — the hub must never invent a "no").
  function _dshMissingOnMachine(def) {
    if (!def || def.agent !== DSH_AGENT) return false;
    var row = _selectedMachineRow();
    return !!(row && row.agentPresence && row.agentPresence.dsh === false);
  }

  function _selectedAgentId() {
    var hidden = _el('ns-agent');
    var value = (hidden && hidden.value) || 'claude:';
    return String(value).replace(/:$/, '');
  }

  // `disabled` is the owner's per-host enable switch
  // (lib/agent-cli-prefs.js) — a preference layer OVER the host detection fact, NOT a replacement for
  // it. `available` stays the host scan's verdict and `disabled` is the switch, so the grid can name
  // both states ("not found" vs "turned off in Settings") without inventing either.
  function agentAvailability(agents, detectKey) {
    if (!detectKey) return { known: true, available: true, path: null, disabled: false };
    if (!agents) return { known: false, available: true, path: null, disabled: false };
    var detail = agents.agents && agents.agents[detectKey] ? agents.agents[detectKey] : agents[detectKey];
    if (detail && typeof detail === 'object') {
      return {
        known: true,
        available: detail.available !== false,
        path: detail.path || detail.realpath || null,
        disabled: detail.disabled === true,
      };
    }
    if (typeof detail === 'boolean') return { known: true, available: detail, path: null, disabled: false };
    return { known: false, available: true, path: null, disabled: false };
  }

  // The picked agent card is not OFFERED when the box has turned that agent off. The
  // grid renders it inert (no click handler, aria-disabled) with a one-line "turned off in Settings"
  // affordance instead of hiding it, so the operator can see the switch exists and where to reverse it.
  function _agentDisabledInSettings(def, agents) {
    var availability = agentAvailability(agents, def.detect);
    return availability.disabled === true;
  }

  // The availability rules and wording live in public/js/new-session-agent-availability.js; this file
  // hands over the host primitives and stays runnable with nothing else loaded (see the file header).
  function _availability(agents, remote) {
    var mod = root && root.NewSessionAgentAvailability;
    if (!mod || typeof mod.bind !== 'function') return null;
    return mod.bind({
      defs: AGENT_DEFS, agents: agents, remote: remote,
      availability: agentAvailability, disabled: _agentDisabledInSettings,
      dshMissing: _dshMissingOnMachine, machineName: _selectedMachineName,
    });
  }

  function renderAgentCards(agents) {
    var grid = _el('ns-agent-grid');
    if (!grid) return;
    var doc = _doc();
    var hidden = _el('ns-agent');
    var selected = (hidden && hidden.value) || 'claude:';
    var remote = _remoteMachineSelected();
    var avail = _availability(agents, remote);
    grid.innerHTML = '';
    AGENT_DEFS.forEach(function(def) {
        var availability = agentAvailability(agents, def.detect);
        var available = availability.available;
        // Per-machine, not per-remote. Only an explicit "the box does not have it"
        // greys the dsh card out; a local card (no machine picked) is never touched by this rule.
        var remoteBlocked = remote && _dshMissingOnMachine(def);
        // The owner turned this agent off on this host — never offered, whichever
        // machine is picked (the switch is per-host, so it is not scoped to `remote`).
        var ownerDisabled = _agentDisabledInSettings(def, agents);
        var notOffered = remoteBlocked || ownerDisabled;
        // "not detected" is the HOST fact and keeps its dashed warning border; an agent
        // the box HAS but the owner turned off is not-offered, not not-detected (`not-detected` would
        // claim the CLI is missing when the scan found it — the two states stay distinct, as in the API).
        var hostMissing = available === false && !ownerDisabled;
        var card = doc.createElement('div');
        card.className = 'ns-agent-card' + (hostMissing ? ' not-detected' : '') + (notOffered ? ' not-available' : '');
        card.style.setProperty('--ns-card-accent', def.accent || def.color);
        card.dataset.value = def.id;
        if (remoteBlocked) {
          card.title = 'DeepSeek Harness is not installed on ' + _selectedMachineName();
          card.setAttribute('aria-disabled', 'true');
          card.onclick = function() { /* The hub refuses a forwarded dsh create with machine_agent_not_installed */ };
          grid.appendChild(card);
          card.innerHTML =
            '<div class="ns-card-icon" style="background:' + def.color + ';color:#fff;">'
              + root.providerIconSvg(def.agent, 22) + '</div>'
            + '<div class="ns-card-text">'
            + '<div class="ns-card-name">' + def.name + '</div>'
            + '<div class="ns-card-sub">not installed on this machine</div>'
            + '</div>';
          return;
        }
        if (ownerDisabled) {
          card.title = def.name + ' is turned off in Settings, so it is not offered here.';
          card.setAttribute('aria-disabled', 'true');
          // Inert: the same shape as a not-offered card — clicking a not-offered agent selects nothing.
          card.onclick = function() { /* A turned-off agent is never selectable */ };
          grid.appendChild(card);
          card.innerHTML =
            '<div class="ns-card-icon" style="background:' + def.color + ';color:#fff;">'
              + (def.agent ? root.providerIconSvg(def.agent, 22) : def.icon) + '</div>'
            + '<div class="ns-card-text">'
            + '<div class="ns-card-name">' + def.name + '</div>'
            + '<div class="ns-card-sub">turned off in Settings</div>'
            + '</div>';
          return;
        }
        if (availability.path) card.title = def.name + ': ' + availability.path;
        else if (availability.known && available === false) {
          // A name that is already a CLI ("Gemini CLI") must not get a second
          // one -- the tooltip read "Gemini CLI CLI not detected on PATH".
          var cliLabel = /CLI$/.test(def.name) ? def.name : def.name + ' CLI';
          card.title = cliLabel + ' not detected on PATH. You can still select it; launch will show the real terminal error if the command is unavailable.';
        }
        // Render a real brand icon when the agent maps to one (claude/codex/
        // gemini/opencode/memda/dsh); otherwise the textual fallback ($, >) stays.
        // Inline color forces the brand tint regardless of theme — these
        // tiles always show on the dark agent-picker background, never on
        // an active highlight, so we don't need the dark-on-light invert
        // that the session-list .active rule applies via currentColor.
        var iconHtml = def.agent
          ? '<div class="ns-card-icon" style="background:' + def.color + ';color:#fff;">'
              + root.providerIconSvg(def.agent, 22) + '</div>'
          : '<div class="ns-card-icon" style="background:' + def.color + '">' + def.icon + '</div>';
        card.innerHTML =
          iconHtml +
          '<div class="ns-card-text">' +
            '<div class="ns-card-name">' + def.name + '</div>' +
            '<div class="ns-card-sub">' + def.sub + (available === false ? ' (not found)' : '') + '</div>' +
          '</div>';
        card.onclick = function() {
          // A card the operator clicked is THEIR choice — the default rule below never moves it;
          // its own reason (a missing / turned-off CLI) is shown inline instead.
          _userPicked = true;
          _select(def.id);
          if (avail) avail.renderHint(def.id);
        };
        grid.appendChild(card);
      });
    // A machine switch — or the owner turning an agent off — can retire the card that was selected; fall
    // back to an agent this box can actually run rather than leaving a not-offered card selected. Keyed on
    // the SAME rules the cards above use (the per-machine dsh rule and the enable switch).
    var retired = AGENT_DEFS.some(function(def) {
      return def.id === selected && ((remote && _dshMissingOnMachine(def)) || _agentDisabledInSettings(def, agents));
    });
    // A retired card, or the modal's own 'claude:' default on
    // a box that lacks Claude Code, moves to an agent this box HAS (rule + wording in the module).
    var next = avail ? avail.nextSelection(selected, { userPicked: _userPicked, retired: retired }) : null;
    if (!next && !avail && retired) next = 'claude:';   // a realm without the module keeps the pre-fix fallback
    if (next) {
      selected = next;
      if (hidden) hidden.value = selected;
    }
    _userPicked = false;
    _select(selected);
    if (avail) avail.renderHint(selected);
  }

  function _select(value) {
    // The hidden input IS the create payload's agent; every selection writes it here, so a realm
    // without the page's own _selectAgentCard (a test, an older bundle) still sends the card on screen.
    var hidden = _el('ns-agent');
    if (hidden && hidden.value !== value) hidden.value = value;
    if (typeof root._selectAgentCard === 'function') root._selectAgentCard(value);
    else _syncDshRows(value);
  }

  // The Auto row is honest about what the
  // server will actually resolve. With no usable delegate pick it keeps today's DeepSeek wording;
  // with one it names that model, because that is the model this card's Auto will run.
  function _defaultOptionLabel() {
    return _delegatePickLabel
      ? 'Auto (your delegate pick: ' + _delegatePickLabel + ')'
      : DEFAULT_OPTION_LABEL;
  }

  // The SAME order the server walks (lib/session-create/dsh-default-pick.js
  // resolveDshDefaultPick) — default:dsh, then default:claude, then default:codex — taking the first
  // ROUTED pick whose route can carry dsh (an anthropic-messages route; a native pick is never
  // an answer for a dsh lead). Read through the EXISTING /api/models/delegate-prefs endpoint
  // (the Models tab's own read, models-tab/parts/05.js:_fetchDelegatePrefs) — no new endpoint, and no
  // server change. A failed read leaves the DeepSeek wording: an unreadable pref is unknown, never a
  // guess, and the server's own resolution is unaffected either way.
  var DELEGATE_PICK_AGENTS = ['dsh', 'claude', 'codex'];

  // Merged with ours — the route feed is the FIELD's own purpose walk (`_dshItems`), not a
  // second `<select>`-feeding walk. null = the walk has not landed (unknown, so no route is judged
  // unusable yet; "Unknown != Dead").
  function _routeServesDsh(routeId) {
    if (!Array.isArray(_dshItems)) return true;
    return _dshItems.some(function(item) {
      var routes = (item && Array.isArray(item.routes)) ? item.routes : [];
      return routes.some(function(route) {
        if (!route) return false;
        var keys = [route.registry_id, route.registryId, route.id, route.provider_id];
        for (var k = 0; k < keys.length; k += 1) {
          if (keys[k] && String(keys[k]) === String(routeId)) return true;
        }
        return false;
      });
    });
  }

  function _loadDshDelegatePick() {
    if (_delegatePickState === 'loading') return _delegatePickInflight;
    _delegatePickState = 'loading';
    var token = (root.state && root.state.token) || '';
    _delegatePickInflight = Promise.all(DELEGATE_PICK_AGENTS.map(function(agent) {
      return fetch('/api/models/delegate-prefs?agent=' + encodeURIComponent(agent) + '&token=' + encodeURIComponent(token))
        .then(function(r) { return r.ok ? r.json() : null; })
        .then(function(body) { return (body && body.effective) || null; })
        .catch(function() { return null; }); // REPORT: an unreadable pref is unknown — the Auto row keeps the DeepSeek wording
    })).then(function(picks) {
      var hit = null;
      for (var i = 0; i < picks.length; i++) {
        var pick = picks[i];
        if (pick && pick.lane === 'routed' && (pick.model || pick.display) && _routeServesDsh(pick.route_id)) { hit = pick; break; }
      }
      _delegatePickLabel = hit ? String(hit.display || hit.model) : '';
      _delegatePickState = 'done';
      // The field owns its own widget — a landed label repaints its empty-row text and
      // nothing else. `setValue` on the value it already holds is the field's own paint seam; a
      // surface with no field (a test realm, an older bundle) simply keeps the label for the mount.
      _dshEmpty.label = _defaultOptionLabel();
      if (_dshField && !_dshPick) _dshField.setValue(null);
      return _delegatePickLabel;
    });
    return _delegatePickInflight;
  }

  function _dshItemFor(items, identityId) {
    var id = String(identityId || '');
    if (!id) return null;
    var list = Array.isArray(items) ? items : [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && String(list[i].identity_id || '') === id) return list[i];
    }
    return null;
  }

  // The catalog route a pinned field choice names. CtmModelChoiceRows keys a route row by its
  // registry id, falling back to the provider id (public/js/model-choice-rows.js routeRowsFor), so
  // all three spellings are honoured here.
  function _dshRouteRow(item, routeKey) {
    var want = String(routeKey || '');
    if (!want) return null;
    var routes = (item && Array.isArray(item.routes)) ? item.routes : [];
    for (var i = 0; i < routes.length; i += 1) {
      var route = routes[i] || {};
      var keys = [route.registry_id, route.registryId, route.id, route.provider_id];
      for (var k = 0; k < keys.length; k += 1) {
        if (keys[k] && String(keys[k]) === want) return route;
      }
    }
    return null;
  }

  // The create payload's `{routeAlias, model}` for a field choice, read off the catalog
  // item the ENGINE ranked — `routeAlias` is the route's provider id and `model` its wire model,
  // the same pair the removed <select>'s option value carried. `null` (the empty "Auto" row, and
  // the pre-catalog state) sends no routeAlias at all: the server picks the default
  // (lib/session-create/dsh-session.js prepareDshRoute).
  function _dshPayloadFor(choice, items) {
    if (!choice || !choice.identity_id) return null;
    var item = _dshItemFor(items, choice.identity_id);
    if (!item) return null;
    // An identity no route can serve for this purpose is refused here too, not just greyed out
    // in the popover — the engine's verdict is the authority on the payload as well as the row.
    if (item.choice && item.choice.servable === false) return null;
    var chosen = item.choice && item.choice.chosen;
    var route = (choice.route && choice.route !== 'auto') ? _dshRouteRow(item, choice.route) : null;
    if (choice.route && choice.route !== 'auto' && !route) return null;   // a pin that is not in this walk is refused
    var routeAlias = String((route && route.provider_id) || (chosen && chosen.route) || '');
    if (!routeAlias) return null;
    var model = route ? (route.model_id || chosen && chosen.model) : (chosen && chosen.model);
    return { routeAlias: routeAlias, model: model ? String(model) : '' };
  }

  // The field's onChoose is this surface's own save. The empty row stores `null` — the
  // server-chosen default, exactly like the removed <select>'s '' option.
  function _onDshChoose(choice) {
    if (!choice) {
      _dshPick = null;
      return Promise.resolve({ ok: true });
    }
    return _loadDshItems().then(function(items) {
      var payload = _dshPayloadFor(choice, items);
      if (!payload) return { ok: false, message: 'That route is not available for the DeepSeek Harness.' };
      _dshPick = payload;
      return { ok: true };
    });
  }

  // The field owns its own catalog walk (loaded when the picker opens). This walk is
  // the same purpose's snapshot, held here so a field CHOICE can be resolved into the create
  // payload synchronously at Create time; it runs once per page.
  function _loadDshItems() {
    if (_dshItems) return Promise.resolve(_dshItems);
    if (_dshLoading) return _dshLoading;
    // The paged catalog must be read through the SHARED loader (fetchAllModelPages in
    // public/js/app/models-paged-client.js) — never with a bare fetch of a paged route, and the
    // route literal must sit on the loader call itself (tests/models-usage-tab-load.test.js).
    // The `purpose` is what makes every item carry the engine's own `choice` block.
    if (typeof root.fetchAllModelPages !== 'function') {
      _dshItems = [];
      return Promise.resolve(_dshItems);
    }
    _dshLoading = Promise.resolve(root.fetchAllModelPages('/api/models/coding-catalog', {
      params: { purpose: DSH_PURPOSE },
      restartOnInvalidToken: true,
    })).then(function(payload) {
      _dshItems = (payload && Array.isArray(payload.items)) ? payload.items : [];
      _dshLoading = null;
      return _dshItems;
    }, function() {
      // HANDLE: a catalog-less server keeps "Auto" — never a dead field (the picker shows its own
      // load error in the popover).
      _dshItems = [];
      _dshLoading = null;
      return _dshItems;
    });
    return _dshLoading;
  }

  // The dsh Model row is a CtmModelPicker.field — the one widget, no <select>.
  // The host div is all this row owns; the field builds its own button and popover (this host
  // never re-renders it). A page without the picker (a test realm, an older bundle) simply has no
  // field — `dshRoutePick()` then answers the server's own default.
  function _mountDshField() {
    if (_dshField) return;
    var host = _el('ns-dsh-model-field');
    var picker = root.CtmModelPicker;
    if (!host || !picker || typeof picker.field !== 'function') return;
    _dshField = picker.field(host, {
      purpose: DSH_PURPOSE,
      label: 'Model',
      value: null,
      empty: _dshEmpty,
      onChoose: _onDshChoose,
    });
  }

  function _ensureDshModelRow() {
    var row = _el('ns-dsh-model-row');
    if (row) { _mountDshField(); return row; }
    var hidden = _el('ns-agent');
    var doc = _doc();
    if (!hidden || !hidden.parentNode || !doc) return null;
    row = doc.createElement('div');
    row.id = 'ns-dsh-model-row';
    row.style.cssText = 'margin-top:8px;display:none;';
    row.innerHTML = '<div id="ns-dsh-model-label" style="font-size:13px;">Model</div>'
      + '<div id="ns-dsh-model-field" data-model-field="' + DSH_PURPOSE + '"></div>'
      + '<span id="ns-dsh-model-hint" style="font-size:11px;color:var(--fg-dim,#565f89);display:block;margin-top:4px;">'
      + 'Routed through CTM\'s model proxy. The default route is chosen server-side.</span>';
    hidden.parentNode.insertBefore(row, hidden.nextSibling);
    _mountDshField();
    return row;
  }

  function _syncDshRows(value) {
    var agentId = String(value || '').replace(/:$/, '');
    var row = _ensureDshModelRow();
    if (row) row.style.display = agentId === DSH_AGENT ? '' : 'none';
    // The "starts on" line belongs to the Claude card alone — re-judge it on every
    // selection (the logic lives in public/js/lead-default-model-ui.js, reached through the global).
    if (root.LeadDefaultModelUi) root.LeadDefaultModelUi.syncLine();
    // dsh now forwards the session's MCP servers (session/new carries the same profile
    // a Claude session gets), so the MCP selector is a normal, enabled control for it — the
    // disabled state and its tooltip are gone.
    if (agentId === DSH_AGENT) _loadDshItems();
  }

  // The create payload's `{routeAlias, model}` — the field's own choice, resolved (null when the
  // default "Auto" row is chosen, or nothing has been picked).
  function dshRoutePick() {
    return _dshPick ? { routeAlias: _dshPick.routeAlias, model: _dshPick.model } : null;
  }

  // Called once per modal open, in place of the inline block it was extracted from.
  function open() {
    // A new modal open starts from the default again — a card clicked in a previous open never
    // pins the selection across dialogs.
    _userPicked = false;
    if (!_wrapped && typeof root._selectAgentCard === 'function') {
      var original = root._selectAgentCard;
      var wrapped = function(value) { original(value); _syncDshRows(value); };
      wrapped.__nsGridSyncsDsh = true;
      root._selectAgentCard = wrapped;
      _wrapped = true;
    }
    renderAgentCards(_agents);
    // Re-read the delegate pick on every open, so a pref changed in the Models tab shows here;
    // the previous label stands until the new answer lands (no flicker, never a blank option).
    _delegatePickState = 'idle';
    _delegatePickInflight = null;
    var pickRead = _loadDshDelegatePick();
    // The read-only
    // "starts on" line is read once per modal open, for the machine the modal will create on. The
    // logic lives in public/js/lead-default-model-ui.js; a page without it simply shows no line.
    var leadRead = root.LeadDefaultModelUi ? root.LeadDefaultModelUi.loadStatus() : null;
    var token = (root.state && root.state.token) || '';
    var agentsRead = fetch('/api/models/available-agents?token=' + encodeURIComponent(token))
      .then(function(r) { return r.json(); })
      .then(function(agents) { _agents = agents; renderAgentCards(agents); })
      .catch(function() { _agents = null; renderAgentCards(null); });
    // The resolved value stays the available-agents payload; the option list is only complete once
    // BOTH reads have settled, so the returned promise waits for the delegate pick too.
    return Promise.all([agentsRead, pickRead, leadRead]).then(function(done) { return done[0]; });
  }

  // A machine switch re-renders the grid (dsh's state) and re-reads the line for the new box.
  function refresh() {
    renderAgentCards(_agents);
    if (root.LeadDefaultModelUi) root.LeadDefaultModelUi.reloadLine();
    return true;
  }

  // The wording lives in public/js/new-session-agent-availability.js — index.html's websocket
  // `error` case calls NewSessionAgentAvailability.handleCreateRefusal(msg) directly.
  root.NewSessionAgentGrid = {
    render: renderAgentCards,
    refresh: refresh,
    open: open,
    dshRoutePick: dshRoutePick,
    _agentDefs: AGENT_DEFS,
    // The pure half of the dsh Model field: the create payload a catalog choice
    // resolves to, for tests/dsh-session.test.js-style payload comparisons (no DOM, no network).
    _dshPayloadForTest: _dshPayloadFor,
    // The pure availability rule (host detection + the per-host enable switch) and the
    // "is this agent turned off" predicate the card table keys on: DOM-free, network-free seams. They
    // stay here because agent-cli-cache-preference.test.js evaluates this file alone and calls both.
    _agentAvailability: agentAvailability,
    _agentDisabledInSettings: _agentDisabledInSettings,
  };
})(typeof window !== 'undefined' ? window : globalThis);

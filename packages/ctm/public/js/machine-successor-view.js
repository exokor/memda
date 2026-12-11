// public/js/machine-successor-view.js
//
// The owner-facing half of the "machine id A is now B" door. A pool member's CTM instance id can be
// re-minted (A -> B, same machine, same Ed25519 member key). Until the owner says so, CTM still names
// A in three durable places — the two pool roles (`machine_responsibilities`: memory-home, fleet-updates),
// the coordinator (`population_assignment.coordinator_ids_json[0]`) and a duplicate `machines` row A
// beside the new row B. This module RENDERS those stale facts on the Machines page's Fleet settings
// section and drives the ONE repair route, `POST /api/machine-identity/successor`.
//
// The policy is PURE (warningPolicy) and exported for tests: it reads a plain state object and returns
// warning rows, each `{kind, text, fingerprint, dismissible:true}`. Design rule: every warning is
// dismissable — every row carries a dismiss control, and a dismissal is kept
// under ONE localStorage fingerprint (kind + ids) so a warning stays hidden until its fingerprint
// changes. The storage read/write is inside try/catch, exactly like the restart banner
// (public/js/restart-banner-policy.js's dismissedFingerprint + public/js/app/restart-banner.js).
//
// It is a classic script loaded right after public/js/fleet-settings-view.js. Every dependency is a
// guarded global read at CALL time (the page seams machinesPageJson/machinesPageUrl/loadMachinesPanel
// and its own state `_machinesPageState`), so a realm without the page — a bare unit harness — renders
// nothing and binds nothing. It never reads a clock and never touches the network except through the
// page's own request seam. public/ is a boot snapshot: a change here needs a dev-role live reload or a
// restart of the serving instance to reach a browser.

(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MachineSuccessorView = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // The ONE localStorage key every dismissal is kept under — a map of fingerprint -> true.
  var DISMISS_KEY = 'ctm.machineSuccessor.dismissed';
  // The one repair door (lib/api/hub-role.js `machineIdentitySuccessor`).
  var ROUTE = '/api/machine-identity/successor';
  // The two closed pool roles (the same names lib/api/machines/parts/01-self-hub.js's selfHub carries).
  var RESPONSIBILITY_LABELS = { 'memory-home': 'Memory home', 'fleet-updates': 'Fleet updates' };

  function text(value) { return String(value == null ? '' : value); }
  function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
  function rootObj() {
    if (typeof globalThis !== 'undefined' && globalThis) return globalThis;
    if (typeof window !== 'undefined' && window) return window;
    return null;
  }
  function esc(value) {
    return text(value).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  /**
   * The owner-facing name of the
   * machine an id names, read from this page's own rows through the ONE label helper — an id the
   * pool does not know reads as the fallback word, never as the id itself.
   */
  function nameOf(state, id) {
    var rows = Array.isArray(state && state.rows) ? state.rows : [];
    var wanted = text(id).trim();
    var g = rootObj();
    var lib = g && g.CTMMachineLabel ? g.CTMMachineLabel : null;
    if (lib) return lib.nameForId(wanted, rows, 'another machine');
    for (var i = 0; i < rows.length; i += 1) {
      if (rows[i] && text(rows[i].instanceId).trim() === wanted) return text(rows[i].displayName || rows[i].hostname).trim() || 'another machine';
    }
    return 'another machine';
  }

  /**
   * `canonicalMachineId`-style resolution on the CLIENT side: an id that names a machine the pool now
   * knows under a different id is NOT stale. This client holds no alias table, so the default is
   * identity; `state.canonicalOf` (a function or a plain map) is the seam a caller with the aliases can
   * fill, and an unknown id is its own canonical id.
   */
  function canonical(state, id) {
    var value = text(id).trim();
    if (!value) return '';
    var resolve = state && state.canonicalOf;
    if (typeof resolve === 'function') return text(resolve(value)).trim() || value;
    if (isRecord(resolve) && resolve[value] != null) return text(resolve[value]).trim() || value;
    return value;
  }

  function machineIds(state) {
    var rows = state && Array.isArray(state.rows) ? state.rows : [];
    var out = [];
    for (var i = 0; i < rows.length; i += 1) {
      var id = rows[i] && text(rows[i].instanceId).trim();
      if (id) out.push(id);
    }
    return out;
  }

  /**
   * The row's member-key DIGEST, in either shape a payload may carry it. The machines list route
   * publishes `memberKeyFingerprint` — the first 16 hex characters of the sha256 of the pinned
   * `peer.memberKey`, NEVER the key itself — and the duplicate grouping reads that. The raw
   * `memberKey` / `peer.memberKey` shapes stay readable as a fallback for a state a caller seeds by
   * hand (a unit harness), and because an older page snapshot may still carry the raw field.
   */
  function keyOf(row) {
    if (!isRecord(row)) return '';
    var digest = text(row.memberKeyFingerprint).trim();
    if (digest) return digest;
    var direct = text(row.memberKey).trim();
    if (direct) return direct;
    return isRecord(row.peer) ? text(row.peer.memberKey).trim() : '';
  }

  /**
   * Two machine rows that carry the SAME non-empty member-key digest are the same machine twice.
   * Returns one warning per shared digest; the row to KEEP is this machine's own id when it is in
   * the pair, else the lexicographically-last id (so the pair is deterministic run to run).
   */
  function duplicateWarnings(state) {
    var rows = state && Array.isArray(state.rows) ? state.rows : [];
    var selfId = text(state && state.selfId).trim();
    var byKey = {};
    for (var i = 0; i < rows.length; i += 1) {
      var id = rows[i] && text(rows[i].instanceId).trim();
      var key = keyOf(rows[i]);
      if (!id || !key) continue;
      if (!byKey[key]) byKey[key] = [];
      byKey[key].push(id);
    }
    var out = [];
    Object.keys(byKey).forEach(function (key) {
      var ids = byKey[key];
      if (ids.length < 2) return;
      var keep = ids.indexOf(selfId) >= 0 ? selfId : ids.slice().sort().pop();
      var drop = ids.filter(function (id) { return id !== keep; })[0];
      out.push({
        kind: 'duplicate-machine',
        keepId: keep,
        dropId: drop,
        fingerprint: 'duplicate:' + ids.slice().sort().join(','),
        text: nameOf(state, drop) + ' and ' + nameOf(state, keep) + ' look like the same machine.',
        dismissible: true,
      });
    });
    return out;
  }

  /**
   * The ONE pure policy. `state`:
   *   { selfId, rows:[{instanceId, memberKeyFingerprint?|memberKey?|peer:{memberKey}}], responsibilities:{name:{assigneeInstanceId}|null},
   *     coordinatorIds:[id], canonicalOf? }
   * Returns warning rows in a stable order (responsibilities, then coordinator, then duplicates); every
   * row is `dismissible:true` and carries a fingerprint that changes only when its own ids change.
   */
  function warningPolicy(state) {
    var s = isRecord(state) ? state : {};
    var selfId = text(s.selfId).trim();
    var known = {};
    machineIds(s).forEach(function (id) { known[canonical(s, id)] = true; });
    if (selfId) known[canonical(s, selfId)] = true;
    var warnings = [];

    var responsibilities = isRecord(s.responsibilities) ? s.responsibilities : {};
    Object.keys(RESPONSIBILITY_LABELS).forEach(function (name) {
      var row = isRecord(responsibilities[name]) ? responsibilities[name] : null;
      var assignee = row ? text(row.assigneeInstanceId).trim() : '';
      if (!assignee || known[canonical(s, assignee)]) return;
      warnings.push({
        kind: 'stale-responsibility',
        role: name,
        staleId: assignee,
        fingerprint: 'responsibility:' + name + ':' + assignee,
        text: RESPONSIBILITY_LABELS[name] + ' is assigned to ' + nameOf(s, assignee) + ', which is not a machine in this pool.',
        dismissible: true,
      });
    });

    var coordinatorIds = Array.isArray(s.coordinatorIds)
      ? s.coordinatorIds.map(function (id) { return text(id).trim(); }).filter(Boolean) : [];
    var coordinator = coordinatorIds[0] || '';
    if (coordinator && !known[canonical(s, coordinator)]) {
      warnings.push({
        kind: 'stale-coordinator',
        role: 'coordinator',
        staleId: coordinator,
        fingerprint: 'coordinator:0:' + coordinator,
        text: 'The coordinator is ' + nameOf(s, coordinator) + ', which is not a machine in this pool.',
        dismissible: true,
      });
    }

    return warnings.concat(duplicateWarnings(s));
  }

  /** The dismissed-fingerprint map, read once per call; a broken read claims NOTHING is dismissed. */
  function dismissedMap() {
    var g = rootObj();
    try {
      var raw = g && g.localStorage ? g.localStorage.getItem(DISMISS_KEY) : null;
      var parsed = raw ? JSON.parse(raw) : null;
      return isRecord(parsed) ? parsed : {};
    } catch (e) {
      return {}; /* expected: private mode / corrupt record — nothing is dismissed, the warning shows */
    }
  }
  function isDismissed(fingerprint) {
    return !!(fingerprint && dismissedMap()[fingerprint] === true);
  }
  function dismiss(fingerprint) {
    if (!fingerprint) return false;
    var g = rootObj();
    try {
      var map = dismissedMap();
      map[fingerprint] = true;
      if (g && g.localStorage) g.localStorage.setItem(DISMISS_KEY, JSON.stringify(map));
      return true;
    } catch (e) {
      return false; /* expected: storage blocked — the row is still removed from the DOM for this session */
    }
  }

  /** The warnings still to show: the policy, minus the fingerprints the owner has dismissed. */
  function visibleWarnings(state, dismissed) {
    var map = isRecord(dismissed) ? dismissed : dismissedMap();
    return warningPolicy(state).filter(function (w) { return map[w.fingerprint] !== true; });
  }

  function dismissButton(fingerprint) {
    return '<button type="button" class="mpc-btn machine-successor-dismiss" data-successor-action="dismiss" '
      + 'data-fingerprint="' + esc(fingerprint) + '" title="Dismiss" aria-label="Dismiss this warning">&times;</button>';
  }

  function rowOpen(warning) {
    return '<p class="mpc-fleet-line machine-successor-warning" data-successor-warning data-kind="' + esc(warning.kind) + '"'
      + (warning.role ? ' data-role="' + esc(warning.role) + '"' : '')
      + (warning.staleId ? ' data-stale="' + esc(warning.staleId) + '"' : '')
      + ' data-fingerprint="' + esc(warning.fingerprint) + '">'
      + '<span class="machine-successor-text">' + esc(warning.text) + '</span> ';
  }

  function warningRowHtml(warning, ids) {
    var html = rowOpen(warning);
    if (warning.kind === 'duplicate-machine') {
      return html
        + '<button type="button" class="mpc-btn" data-successor-action="merge" data-drop="' + esc(warning.dropId) + '" '
        + 'data-keep="' + esc(warning.keepId) + '">Merge into ' + esc(warning.keepId) + '</button> '
        + dismissButton(warning.fingerprint) + '</p>';
    }
    var options = ids.map(function (id) { return '<option value="' + esc(id) + '">' + esc(id) + '</option>'; }).join('');
    return html
      + '<select class="machine-successor-select" data-successor-select aria-label="Choose the machine that replaces ' + esc(warning.staleId) + '">'
      + options + '</select> '
      + '<button type="button" class="mpc-btn" data-successor-action="now">This is now&hellip;</button> '
      + dismissButton(warning.fingerprint) + '</p>';
  }

  /** The warnings' markup for one state (defaulting to the page's own state), or '' when nothing is stale. */
  function render(state) {
    var s = isRecord(state) ? state : pageState();
    if (!s) return '';
    var warnings = visibleWarnings(s);
    if (!warnings.length) return '';
    var ids = machineIds(s);
    return '<div class="mpc-fleet-group machine-successor" data-machine-successor-warnings>'
      + warnings.map(function (w) { return warningRowHtml(w, ids); }).join('')
      + '</div>';
  }

  /** The page's own state (`_machinesPageState`) as the policy's state, or null in a bare realm. */
  function pageState() {
    var g = rootObj();
    var s = g ? g._machinesPageState : null;
    if (!isRecord(s)) return null;
    var selfHub = isRecord(s.selfHub) ? s.selfHub : {};
    var population = isRecord(selfHub.population) ? selfHub.population : null;
    var assignment = population && isRecord(population.assignment) ? population.assignment : null;
    return {
      selfId: text(s.selfInstanceId),
      rows: Array.isArray(s.machines) ? s.machines : [],
      responsibilities: isRecord(selfHub.responsibilities) ? selfHub.responsibilities : {},
      coordinatorIds: assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [],
    };
  }

  /** The page's own request helper (it owns the token, the headers and the error code). */
  function request(path, init) {
    var g = rootObj();
    var json = g && typeof g.machinesPageJson === 'function' ? g.machinesPageJson : null;
    var url = g && typeof g.machinesPageUrl === 'function' ? g.machinesPageUrl : null;
    if (!json || !url) return Promise.resolve(null);
    return Promise.resolve(json(url(path), init));
  }
  function reload() {
    var g = rootObj();
    var fn = g && typeof g.loadMachinesPanel === 'function' ? g.loadMachinesPanel : null;
    return fn ? fn() : null;
  }
  /** The page's ONE toast (it owns the panel's own live region); a bare realm simply says nothing. */
  function toast(message) {
    var g = rootObj();
    if (g && typeof g.machinesPageToast === 'function') g.machinesPageToast(message);
  }
  function errorText(result) {
    var g = rootObj();
    if (g && typeof g.machinesPageServerPlain === 'function' && result) {
      return g.machinesPageServerPlain(result.data, result.status, "Couldn't re-key that machine — try again");
    }
    return "Couldn't re-key that machine — try again";
  }

  /** POST the ONE repair route, then re-read the page so the warning clears on its own. */
  function submit(node, priorId, successorId) {
    if (!priorId || !successorId || priorId === successorId) {
      toast('Choose a different machine to re-key onto.');
      return Promise.resolve(null);
    }
    if (node) node.disabled = true;
    return request(ROUTE, { method: 'POST', body: { priorId: priorId, successorId: successorId } })
      .then(function (result) {
        if (!result || result.ok !== true) { toast(errorText(result)); return null; }
        toast('Re-keyed ' + priorId + ' → ' + successorId + '.');
        return reload();
      })
      .catch(function () { toast("Couldn't re-key that machine — try again"); return null; })
      .then(function (value) { if (node) node.disabled = false; return value; });
  }

  /**
   * ONE delegated click listener for the warnings' own buttons (This is now… / Merge into <B> / ×).
   * Idempotent, and it installs on the panel that holds the section — the same panel
   * fleet-settings-view.js binds its own listener to.
   */
  function mount(panel) {
    if (!panel || typeof panel.addEventListener !== 'function') return false;
    if (panel.dataset && panel.dataset.machineSuccessorBound === '1') return true;
    if (panel.dataset) panel.dataset.machineSuccessorBound = '1';
    panel.addEventListener('click', function (event) {
      var node = (event && event.target && typeof event.target.closest === 'function')
        ? event.target.closest('[data-successor-action]') : null;
      if (!node || typeof node.getAttribute !== 'function') return false;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      var action = text(node.getAttribute('data-successor-action'));
      var row = typeof node.closest === 'function' ? node.closest('[data-successor-warning]') : null;
      if (action === 'dismiss') {
        dismiss(text(node.getAttribute('data-fingerprint')));
        if (row && row.parentNode) row.parentNode.removeChild(row);
        return true;
      }
      if (action === 'merge') {
        submit(node, text(node.getAttribute('data-drop')), text(node.getAttribute('data-keep')));
        return true;
      }
      if (action === 'now') {
        var select = row && typeof row.querySelector === 'function' ? row.querySelector('[data-successor-select]') : null;
        submit(node, row ? text(row.getAttribute('data-stale')) : '', select ? text(select.value) : '');
        return true;
      }
      return false;
    });
    return true;
  }

  return {
    warningPolicy: warningPolicy,
    visibleWarnings: visibleWarnings,
    render: render,
    mount: mount,
    pageState: pageState,
    DISMISS_KEY: DISMISS_KEY,
    ROUTE: ROUTE,
    // The pure seams a unit test drives without a DOM.
    __test: { canonical: canonical, keyOf: keyOf, dismissedMap: dismissedMap, isDismissed: isDismissed, dismiss: dismiss },
  };
}));

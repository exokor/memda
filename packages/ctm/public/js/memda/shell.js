'use strict';
// Memda view shell.
//
// Replaces the old 13-way `if/else` router in MD.showView with a shell that
// owns a monotonically-increasing generation counter. Every async write in a
// mounted view is gated on `ctx.isCurrent()`, so a slow response from a
// previous view can never paint over the current one (the "click Tasks, get
// Skills content" bug).
//
// UMD wrapper mirrors public/js/memda/transport.js: browser global
// (`window.MemdaShell`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaShell = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  function resetChildren(node, nodes) {
    var list = nodes || [];
    if (typeof node.replaceChildren === 'function') {
      node.replaceChildren.apply(node, list);
      return;
    }
    while (node.firstChild) node.removeChild(node.firstChild);
    for (var i = 0; i < list.length; i += 1) node.appendChild(list[i]);
  }

  // Legacy id -> redesigned surface (+ inner tab). Keeps every existing caller
  // (inline `MD.showView('entities')` handlers, `localStorage['memda-view']`
  // restore, index.html) working while the nav shows six surfaces. Moved here
  // from the retired legacy view adapter; its `view` / `tabsView`
  // wrappers had no caller left once every surface became a native view.
  var LEGACY_VIEW_MAP = {
    chat: { viewId: 'chat' },
    skills: { viewId: 'skills' },
    tasks: { viewId: 'jobs' },
    mcp: { viewId: 'connections' },
    brain: { viewId: 'memory', params: { tab: 'knowledge' } },
    entities: { viewId: 'memory', params: { tab: 'entities' } },
    timeline: { viewId: 'memory', params: { tab: 'timeline' } },
    questions: { viewId: 'memory', params: { tab: 'conflicts' } },
    status: { viewId: 'system', params: { tab: 'status' } },
    health: { viewId: 'system', params: { tab: 'health' } },
    actions: { viewId: 'system' },
    eval: { viewId: 'system' },
  };

  // A legacy id maps onto its redesigned surface; anything else (a new-style id,
  // or an id the redesign does not own) passes through with fresh, empty params.
  // The returned `params` is always a new object, so a caller cannot mutate the
  // map's own tab entry.
  function mapLegacyId(id) {
    var mapped = LEGACY_VIEW_MAP[id];
    if (!mapped) return { viewId: id, params: {} };
    var params = {};
    if (mapped.params) {
      Object.keys(mapped.params).forEach(function(key) { params[key] = mapped.params[key]; });
    }
    return { viewId: mapped.viewId, params: params };
  }

  function normalizeMap(mapView, viewId) {
    var mapped = mapView ? mapView(viewId) : viewId;
    if (mapped == null) return { viewId: viewId, params: {} };
    if (typeof mapped === 'string') return { viewId: mapped, params: {} };
    return { viewId: mapped.viewId || viewId, params: mapped.params || {} };
  }

  // The ONE location instance per surface, built from that surface's own
  // transport (`api`). Resolved lazily — the page loads location.js AFTER this
  // file, and a page where it failed to load must degrade to "no Location
  // control", never throw out of the shell mount.
  function createLocation(api, scope) {
    var win = scope || (typeof window !== 'undefined' ? window : globalThis);
    var mod = win && win.MemdaLocation;
    if (!mod || typeof mod.create !== 'function') return null;
    return mod.create({ api: api });
  }

  function create(options) {
    options = options || {};
    var root = options.root;
    if (!root) throw new Error('MemdaShell.create: root element is required');
    var api = options.api || null;
    // Created here, from this surface's transport, and handed to the
    // views (and through them to the conversation) as a mount option.
    var location = createLocation(api);
    moduleApi.location = location;
    var surface = options.surface || 'desktop';
    var views = Array.isArray(options.views) ? options.views.slice() : [];
    var storage = options.storage || null;
    var mapView = typeof options.mapView === 'function' ? options.mapView : null;

    var byId = {};
    views.forEach(function(view) { byId[view.id] = view; });

    // The shell root is the CSS size container the switcher's
    // `@container memda-shell` query measures. The phone's root already carries
    // `.memda-shell-root`; the desktop's is #memda-panel, so the shell tags
    // whatever element it is handed with `.memda-shell` and the stylesheet names
    // both. CSS-only — there is no surface branch here.
    if (root.classList && typeof root.classList.add === 'function') root.classList.add('memda-shell');

    var subnav = root.querySelector ? root.querySelector('.memda-subnav') : null;
    if (!subnav) {
      subnav = document.createElement('div');
      subnav.className = 'memda-subnav';
      root.appendChild(subnav);
    }
    var body = root.querySelector ? (root.querySelector('.memda-body') || root.querySelector('[data-memda-body]')) : null;
    if (!body) {
      body = document.createElement('div');
      body.className = 'memda-body';
      root.appendChild(body);
    }

    var buttons = {};
    var viewButtons = views.map(function(view) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'memda-subnav-btn';
      btn.textContent = view.title || view.id;
      btn.dataset.memdaView = view.id;
      btn.dataset.memdaAction = 'nav:' + view.id;
      btn.setAttribute('data-memda-view', view.id);
      btn.setAttribute('data-memda-action', 'nav:' + view.id);
      btn.onclick = function() { show(view.id); };
      buttons[view.id] = btn;
      return btn;
    });

    // ONE compact section switcher, rendered as the FIRST child of
    // the sub-nav on BOTH surfaces (desktop and phone get identical DOM — the
    // parity test compares them). On a narrow shell the seven view buttons hide
    // and the switcher is the whole nav; on a wide one the switcher is
    // `display: none` and the strip is unchanged. There is NO surface branch —
    // only CSS (`@container memda-shell`, public/css/memda.css) decides which
    // control is visible. It deliberately carries no `data-memda-view` (tests
    // count those buttons); `data-memda-action="nav:menu"` is the one new action.
    var switchTitle = document.createElement('span');
    switchTitle.className = 'memda-subnav-switch-title';
    var switchBadge = document.createElement('span');
    switchBadge.className = 'memda-subnav-badge';
    switchBadge.hidden = true;
    var switchCaret = document.createElement('span');
    switchCaret.className = 'memda-subnav-switch-caret';
    switchCaret.setAttribute('aria-hidden', 'true');
    switchCaret.textContent = '▾';
    var switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'memda-subnav-switch';
    switchBtn.dataset.memdaAction = 'nav:menu';
    switchBtn.setAttribute('data-memda-action', 'nav:menu');
    switchBtn.setAttribute('aria-haspopup', 'menu');
    switchBtn.setAttribute('aria-expanded', 'false');
    switchBtn.appendChild(switchTitle);
    switchBtn.appendChild(switchBadge);
    switchBtn.appendChild(switchCaret);

    resetChildren(subnav, [switchBtn].concat(viewButtons));

    var gen = 0;
    var currentHandle = null;
    var controller = null;
    var currentViewId = null;
    var currentParams = {};

    function markActive(viewId) {
      Object.keys(buttons).forEach(function(id) {
        var btn = buttons[id];
        if (id === viewId) btn.classList.add('active');
        else btn.classList.remove('active');
      });
      // The switcher names the current view, so "where am I?" is answered while
      // the strip is collapsed.
      var view = byId[viewId];
      switchTitle.textContent = view && view.title ? view.title : String(viewId == null ? '' : viewId);
    }

    // ── The switcher's open/close lifecycle ───────────────────────────
    // The list is open while `.memda-subnav` carries `is-open`; the switch's
    // `aria-expanded` mirrors it. Every close path is funnelled through
    // setMenuOpen() so the class and the ARIA state can never drift apart.
    function isMenuOpen() {
      return typeof subnav.classList !== 'undefined' && subnav.classList.contains('is-open');
    }

    function setMenuOpen(open) {
      var next = !!open;
      if (next) subnav.classList.add('is-open');
      else subnav.classList.remove('is-open');
      switchBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
    }

    function onDocumentKeydown(event) {
      if (!isMenuOpen()) return;
      var key = event && event.key;
      if (key === 'Escape' || key === 'Esc') setMenuOpen(false);
    }

    // A pointerdown anywhere outside the sub-nav closes the list. The parent
    // walk (rather than `Node.contains`) keeps this working against the minimal
    // DOM shim the unit tests mount over.
    function onDocumentPointerdown(event) {
      if (!isMenuOpen()) return;
      for (var node = event && event.target; node; node = node.parentNode) {
        if (node === subnav) return;
      }
      setMenuOpen(false);
    }

    switchBtn.onclick = function() { setMenuOpen(!isMenuOpen()); };

    // Two document-level listeners, added once and removed in destroy() — no
    // leaks, and nothing survives the shell it belongs to.
    var documentBound = false;
    if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onDocumentKeydown);
      document.addEventListener('pointerdown', onDocumentPointerdown);
      documentBound = true;
    }

    // Nav badge: a count in the view's own nav button, so "what needs me?"
    // is visible without opening the view. textContent only — the number is the
    // only thing ever written, never markup.
    // The switcher shows the SUM of the OTHER views' badges (the
    // current view is already named by the switch title), hidden at 0.
    var badgeCounts = {};

    function refreshSwitchBadge() {
      var sum = 0;
      views.forEach(function(view) {
        if (view.id === currentViewId) return;
        var n = Number(badgeCounts[view.id]);
        if (isFinite(n) && n > 0) sum += n;
      });
      switchBadge.textContent = sum > 0 ? String(sum) : '';
      switchBadge.hidden = sum <= 0;
    }

    function setBadge(viewId, n) {
      var btn = buttons[viewId];
      if (!btn) return;
      var count = Number(n);
      if (!isFinite(count)) count = 0;
      var badge = btn.querySelector ? btn.querySelector('.memda-subnav-badge') : null;
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'memda-subnav-badge';
        btn.appendChild(badge);
      }
      badge.textContent = count > 0 ? String(count) : '';
      badge.hidden = count <= 0;
      badgeCounts[viewId] = count;
      refreshSwitchBadge();
    }

    // Health pill: one indicator for the whole surface, appended to
    // the sub-nav AFTER every view button so it never displaces one. It is
    // created only when there is something to say and hidden for `ok`/`info` —
    // "avoid using an alert merely to provide information" (Apple HIG).
    // Text goes through textContent only; `data-level` is the styling hook.
    var healthPill = null;

    function setHealth(model) {
      var level = model && typeof model === 'object' ? String(model.level || '') : '';
      if (level !== 'warning' && level !== 'error') {
        if (healthPill) healthPill.hidden = true;
        return null;
      }
      if (!healthPill) {
        healthPill = document.createElement('button');
        healthPill.type = 'button';
        healthPill.id = 'memda-health-pill';
        healthPill.className = 'memda-health-pill';
        healthPill.onclick = function() { show('system'); };
        subnav.appendChild(healthPill);
      }
      healthPill.dataset.level = level;
      healthPill.setAttribute('data-level', level);
      healthPill.textContent = String(model.label == null ? '' : model.label);
      healthPill.title = String(model.title == null ? '' : model.title);
      healthPill.hidden = false;
      return healthPill;
    }

    // One refresh pass over every view that declares `badge(api)`; a rejected
    // probe reports and leaves the last good count in place (REPORT).
    function refreshBadges() {
      // The switcher's sum depends on WHICH view is current, so it is recomputed
      // here too — a view switch with no badge probes must not leave a stale sum.
      refreshSwitchBadge();
      var probes = views.filter(function(view) { return typeof view.badge === 'function'; });
      return Promise.all(probes.map(function(view) {
        return Promise.resolve()
          .then(function() { return view.badge(api); })
          .then(function(n) { setBadge(view.id, n); })
          .catch(function(error) {
            console.warn('[memda-shell] badge refresh failed', view.id, error);
          });
      }));
    }

    function show(viewId, params) {
      var mapped = normalizeMap(mapView, viewId);
      var resolvedId = mapped.viewId;
      var resolvedParams = params || mapped.params || {};
      var view = byId[resolvedId];
      if (!view) {
        view = views[0];
        if (!view) return;
        resolvedId = view.id;
      }

      // Picking a view — by any path — closes the switcher's list.
      setMenuOpen(false);

      gen += 1;
      var myGen = gen;

      if (controller) {
        try { controller.abort(); } catch (error) {
          console.warn('[memda-shell] abort failed', error);
        }
      }
      if (currentHandle && typeof currentHandle.unmount === 'function') {
        try { currentHandle.unmount(); } catch (error) {
          console.warn('[memda-shell] unmount failed', error);
        }
      }
      currentHandle = null;
      currentViewId = resolvedId;
      currentParams = resolvedParams;

      resetChildren(body);

      controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var ctx = {
        api: api,
        location: location,
        signal: controller ? controller.signal : undefined,
        surface: surface,
        params: resolvedParams,
        isCurrent: function() { return myGen === gen; },
        navigate: function(id, p) { show(id, p); },
        refreshBadges: refreshBadges,
      };
      try {
        currentHandle = view.mount(body, ctx) || null;
      } catch (error) {
        // REPORT: a throwing mount must not leave the panel with no active tab, no
        // persisted view, and a blank body. Surface it and keep the shell consistent.
        currentHandle = null;
        console.error('[memda-shell] mount failed', viewId, error);
        resetChildren(body);
        var failed = document.createElement('div');
        failed.className = 'memda-empty';
        failed.textContent = 'This view failed to load.';
        body.appendChild(failed);
      }

      markActive(resolvedId);
      // Badges refresh on every view switch, not just the badged view's own.
      refreshBadges();

      if (storage && typeof storage.set === 'function') {
        try { storage.set('memda-view', resolvedId); } catch (error) {
          console.warn('[memda-shell] storage.set failed', error);
        }
      }
    }

    function current() {
      return { viewId: currentViewId, params: currentParams };
    }

    function destroy() {
      gen += 1;
      if (controller) {
        try { controller.abort(); } catch (error) {
          console.warn('[memda-shell] destroy abort failed', error);
        }
      }
      if (currentHandle && typeof currentHandle.unmount === 'function') {
        try { currentHandle.unmount(); } catch (error) {
          console.warn('[memda-shell] destroy unmount failed', error);
        }
      }
      currentHandle = null;
      controller = null;
      // The switcher's document listeners go with the shell (no leaks).
      if (documentBound) {
        document.removeEventListener('keydown', onDocumentKeydown);
        document.removeEventListener('pointerdown', onDocumentPointerdown);
        documentBound = false;
      }
      if (subnav.parentNode) subnav.parentNode.removeChild(subnav);
      if (body.parentNode) body.parentNode.removeChild(body);
      buttons = {};
      badgeCounts = {};
      byId = {};
    }

    // Initial view: an explicit `initialView`, overridden by stored state.
    var startView = options.initialView || 'chat';
    if (storage && typeof storage.get === 'function') {
      try {
        var saved = storage.get('memda-view');
        if (saved) startView = saved;
      } catch (error) {
        console.warn('[memda-shell] storage.get failed', error);
      }
    }
    var start = normalizeMap(mapView, startView);
    show(start.viewId, start.params);

    return {
      show: show, current: current, destroy: destroy, body: body, subnav: subnav,
      setBadge: setBadge, refreshBadges: refreshBadges, setHealth: setHealth,
      // The surface location instance this shell mounted (see above).
      location: location,
    };
  }

  // A single list of views: the desktop panel (public/js/memda.js) and
  // the phone (public/m/app.js) both mount the same seven native views, so a
  // view that is added, renamed or removed appears on both surfaces — a view
  // reachable from only one of them is the parity bug this order exists to catch.
  // Missing globals are filtered out (not thrown on): a script tag that failed
  // to load must degrade the nav, never take the whole surface down.
  //
  // Provenance of this order (it was memda.js's inline `_buildMemdaViews` list
  // until then):
  //   Chat (views/chat.js) owns the thread list and mounts the
  //          conversation pane from MemdaChatConversation.
  //   Inbox (views/inbox.js), the attention surface.
  //   Jobs (views/jobs.js) over jobs/job_runs; MD.renderTasks is gone.
  //   Skills (views/skills.js): a SKILL.md folder, its enabled state and
  //          its execution history — nothing else.
  //   Memory (views/memory.js): Knowledge / Entities / Timeline /
  //          Conflicts; legacy ids (brain/entities/timeline/questions) map here.
  //   Connections (views/connections.js): accounts, MCP gateway,
  //          policies.
  //   System (views/system.js): daemon status, scheduler jobs, the four
  //          maintenance actions, MCP tool usage; legacy ids (status, health,
  //          listening, actions, eval) map here.
  var VIEW_GLOBALS = [
    'MemdaChatView',
    'MemdaInboxView',
    'MemdaJobsView',
    'MemdaSkillsView',
    'MemdaMemoryView',
    'MemdaConnectionsView',
    'MemdaSystemView',
  ];

  function defaultViews(scope) {
    var win = scope || (typeof window !== 'undefined' ? window : globalThis);
    return VIEW_GLOBALS.map(function(name) {
      return win ? win[name] : null;
    }).filter(Boolean);
  }

  // The module object is named so the Location instance above has ONE
  // address a module outside the view tree can read (memda-session.js's
  // terminal prompt path). Null until a shell mounts on this page.
  var moduleApi = { create: create, defaultViews: defaultViews, mapLegacyId: mapLegacyId, location: null };

  return moduleApi;
});

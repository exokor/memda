// public/js/machine-hub-controls.js
//
// The ONE Hub control surface both pages mount: the role/readiness section appended to each existing
// machine card, the accessible role/history dialogs, the population request builder Fleet settings
// posts through (configRequestBody), and the single-flight pending-operation reads. It is a classic script loaded BEFORE its parents
// (public/index.html, public/m/index.html) and it is DOM-light on purpose:
//
//   * every dependency is injected — `document`, `request` (the page's own JSON adapter), `refresh`
//     (the page's own reload), `now`, `uuid` — so a vm spec drives it with a fake DOM, causal
//     promises and an injected clock. Nothing here calls `Date.now()` or `fetch` on a tested path.
//   * it installs NO observer and NO timer: the pending-operation read rides the page's OWN render
//     cadence (`paint()`), coalesced to one in-flight read per operation, plus the one immediate read
//     the 202 answer allows. Nothing is fetched per card.
//   * the parents keep exactly two guarded hooks (`machineHubControlsAccept` / `machineHubControlsPaint`),
//     so an older unit VM that never loaded this file behaves exactly as before.
//
// WHAT IT REFUSES TO DO. It never displays an optimistic success: a saved configuration is PENDING
// until the target's own operation read says otherwise, a refusal is rendered with the target's code
// and a safe settings link, a stale preflight re-reads the facts instead of committing, and an
// ambiguous response reads the operation by request id instead of sending a second intent.

var MACHINE_HUB_REQUEST_TIMEOUT_MS = 0; // no client-side timer: the page's own cadence bounds reads
// The coordinator-switch module's ONE hook (a guarded global — it loads before this file, so a
// realm without it degrades to today's UI). Every line of that feature's work lives over there.
function coordinatorSwitchUi(kind, what, ctx) { var g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null); var m = g && g.COORDINATOR_SWITCH_CONTROLS; return m && typeof m.ui === 'function' ? m.ui(kind, what, ctx || {}) : null; }
function machineHubControlsPaths(instanceId, isSelf) {
  var id = encodeURIComponent(String(instanceId || ''));
  return {
    preflight: isSelf ? '/api/hub-role/preflight' : '/api/machines/' + id + '/hub-role/preflight',
    commit: isSelf ? '/api/hub-role' : '/api/machines/' + id + '/hub-role',
    operation: function (requestId) {
      return isSelf
        ? '/api/hub-role/operations/' + encodeURIComponent(String(requestId || ''))
        : '/api/machines/' + id + '/hub-role/operations/' + encodeURIComponent(String(requestId || ''));
    },
    population: isSelf ? '/api/population-assignment' : '/api/machines/' + id + '/population-assignment',
  };
}

// Every WORD a dialog shows is built by public/js/machine-hub-presenter.js (the
// pure "canonical facts in, escaped view/HTML out" module, loaded before this one). This file keeps
// only the DOM, the focus trap, the request lifecycle and the state that ties them together.

function machineHubControlsCreate(deps) {
  var d = deps || {};
  var presenter = d.presenter || (typeof MACHINE_HUB_PRESENTER === 'object' ? MACHINE_HUB_PRESENTER : null);
  var kind = String(d.kind || 'desktop');
  var doc = d.document || (typeof document !== 'undefined' ? document : null);
  var clock = typeof d.now === 'function' ? d.now : function () { return Date.now(); };
  var seq = 0;
  var uuid = typeof d.uuid === 'function' ? d.uuid : function () {
    // The browser's own CSPRNG id when the page has one (an ordinary web platform API — no flag, no
    // polyfill, no new dependency); the counter+clock form is the vm/no-crypto fallback.
    var cryptoRef = typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function' ? crypto : null;
    if (cryptoRef) return String(cryptoRef.randomUUID());
    seq += 1;
    return 'hubreq-' + seq + '-' + String(Math.trunc(Number(clock()) || 0), 36);
  };
  var view = presenter;

  /**
   * This page's OWN fact "this machine's population is not configured" — the self
   * machine from `state.selfHub.population`, a peer from that row's own field (absent ⇒ nothing is
   * claimed). The verdict itself is the presenter's pure predicate, so the setup note and the self
   * card's label can never state different things about the same fact.
   */
  function populationNotConfigured(machineId) {
    var id = String(machineId || '');
    if (state.selfInstanceId && id === state.selfInstanceId) {
      return view.populationNotConfigured(view.isRecord(state.selfHub) ? state.selfHub.population : null);
    }
    var row = state.rowsById[id];
    return view.populationNotConfigured(row && view.isRecord(row.population) ? row.population : null);
  }

  var state = {
    kind: kind,
    rows: [],
    rowsById: {},
    selfHub: null,
    selfInstanceId: '',
    adapter: null,
    container: null,
    document: doc,
    // requestId -> { machineId, requestId, state, terminal, inflight, reads }
    operations: {},
    dialog: null,
    lastPaintAt: 0,
    paintCount: 0,
  };

  function now() {
    var value = Number(clock());
    return Number.isFinite(value) ? value : 0;
  }

  function documentRef() {
    return state.document || d.document || (typeof document !== 'undefined' ? document : null);
  }

  // ── the sections this controller is assembled from ──────────────────────────────────────────
  /**
   * The controller is ONE factory of named sections, each closing over the SAME `state`, `d`,
   * `doc`, `clock`, `view` and `esc` declared above — a section is a plain function so that
   * nothing about the shipped behaviour changes: the same functions, hoisted the same way,
   * reading the same live state. Every name a section publishes is re-bound below to the very
   * same function object, so every call site in this file — and the public API at the bottom —
   * keeps resolving exactly what it resolved before.
   */
  function createRequestSeam() {
    // ── the request seam ─────────────────────────────────────────────────────────────────────────
    /**
     * EVERY adapter answers the same internal typed response `{ok, status, data, error}`. Two real
     * shapes are normalized here — and they must be told apart by their EXPLICIT fields, never by the
     * mere presence of `ok`, because the phone's raw body also carries one:
     *
     *   * the desktop's `machinesPageJson` is a WRAPPER: it has own `status` AND own `data`;
     *   * the phone's private `api` (public/m/app.js) resolves the RAW JSON body — which for these
     *     routes is `{ok:true, preflightId, effects, …}` — and THROWS `{status, payload}` for a
     *     non-2xx. Reading a raw body as a wrapper would set `data = undefined`, i.e. every phone
     *     action would silently lose its payload.
     *
     * A raw record's own boolean `ok` is kept exactly: `ok:false` stays a TYPED refusal (its status is
     * unknown because the phone api throws rather than resolves a non-2xx), `ok:true` is a resolved
     * HTTP success whose body is the data.
     */
    function request(path, options) {
      var adapter = state.adapter || {};
      if (typeof adapter.request !== 'function') {
        return Promise.resolve({ ok: false, status: 0, data: null, error: { code: 'no_request_adapter' } });
      }
      return Promise.resolve()
        .then(function () { return adapter.request(path, options || {}); })
        .then(function (result) {
          if (view.isRecord(result)
            && Object.prototype.hasOwnProperty.call(result, 'status')
            && Object.prototype.hasOwnProperty.call(result, 'data')) {
            return { ok: result.ok === true, status: Number(result.status) || 0, data: result.data === undefined ? null : result.data };
          }
          var body = result === undefined ? null : result;
          if (view.isRecord(body) && typeof body.ok === 'boolean') {
            return { ok: body.ok === true, status: body.ok === true ? 200 : 0, data: body };
          }
          return { ok: true, status: 200, data: body };
        })
        .catch(function (error) {
          var payload = (error && (error.payload || error.data)) || null;
          return {
            ok: false,
            status: Number(error && error.status) || 0,
            data: payload,
            error: error || { code: 'request_failed' },
          };
        });
    }

    function payloadCode(result) {
      var data = result && result.data;
      if (view.isRecord(data) && typeof data.code === 'string' && data.code) return data.code;
      if (view.isRecord(data) && typeof data.error === 'string' && data.error) return data.error;
      var error = result && result.error;
      if (error && typeof error.code === 'string' && error.code) return error.code;
      return '';
    }

    function refreshPage() {
      var adapter = state.adapter || {};
      if (typeof adapter.refresh !== 'function') return Promise.resolve(false);
      try {
        return Promise.resolve(adapter.refresh()).then(function () { return true; }, function () { return false; });
      } catch (error) {
        return Promise.resolve(false);
      }
    }

    function safeFields(result) {
      var data = result && result.data;
      return view.isRecord(data) ? data : {};
    }
    return {
      request: request,
      payloadCode: payloadCode,
      refreshPage: refreshPage,
      safeFields: safeFields,
    };
  }
  var seam = createRequestSeam();

  function createPanelController() {
    // ── facts from the batch read (NO per-card network) ──────────────────────────────────────────
    function acceptMachines(listData, adapter) {
      if (adapter) state.adapter = adapter;
      var data = view.isRecord(listData) ? listData : {};
      var rows = Array.isArray(data.machines) ? data.machines : [];
      state.rows = rows;
      state.rowsById = {};
      for (var i = 0; i < rows.length; i += 1) {
        var id = String((rows[i] && rows[i].instanceId) || '');
        if (id) state.rowsById[id] = rows[i];
      }
      state.selfHub = view.isRecord(data.selfHub) ? data.selfHub : null;
      // A batch whose selfHub is missing/malformed CLEARS the old self identity: a stale "this
      // machine" must never survive a refresh and keep claiming the local self route/proof.
      if (state.selfHub && state.selfHub.instanceId) state.selfInstanceId = String(state.selfHub.instanceId);
      else state.selfInstanceId = '';
      return rows;
    }

    /**
     * The ONE projection of an id onto machine facts. The self machine is NOT a member of
     * `data.machines` — the canonical batch carries its facts only in the top-level `selfHub` block —
     * so self is projected HERE, from `state.selfHub`, and `hubViewFor` / `nameFor` / `paintCard` /
     * `settingsUrlFor` all read this same helper. Self is never pushed into the peer rows (that would
     * corrupt the peer counts and the toolbar) and nothing here fetches per card.
     */
    function machineFor(instanceId) {
      var id = String(instanceId || '');
      if (!id) return null;
      if (id === state.selfInstanceId) {
        var self = view.isRecord(state.selfHub) ? state.selfHub : {};
        var label = String(self.displayName || self.hostname || self.name || '').trim();
        return {
          instanceId: id,
          displayName: label || 'This machine',
          hub: view.isRecord(self.hub) ? self.hub : null,
          self: true,
        };
      }
      return state.rowsById[id] || null;
    }

    function hubViewFor(instanceId) {
      var machine = machineFor(instanceId);
      return view.normalize(machine && machine.hub, { now: now() });
    }

    function isSelf(instanceId) {
      return !!state.selfInstanceId && String(instanceId) === state.selfInstanceId;
    }

    function nameFor(instanceId) {
      return view.machineName(machineFor(instanceId) || { instanceId: instanceId });
    }

    // ── painting: ONE role section per card + ONE setup toolbar ─────────────────────────────────
    function createElement(tag) {
      var owner = documentRef();
      if (!owner || typeof owner.createElement !== 'function') return null;
      return owner.createElement(tag);
    }

    function holderIn(card, className) {
      var holder = card && typeof card.querySelector === 'function' ? card.querySelector('.' + className) : null;
      if (holder) return holder;
      holder = createElement('div');
      if (!holder) return null;
      holder.className = className;
      if (typeof holder.setAttribute === 'function') holder.setAttribute('data-machine-hub-holder', className);
      if (card && typeof card.appendChild === 'function') card.appendChild(holder);
      return holder;
    }

    function paintCard(card) {
      if (!card || typeof card.getAttribute !== 'function') return null;
      // ONLY the real card element is painted: the desktop renders `<article class="machine-page-card">`
      // and the phone `<article class="mp-card">`, while machine-pool-shared.js ALSO emits NESTED
      // `<div data-machine-id>` access blocks (with the same id) inside a card. Painting those produced
      // a second role section per machine, so a nested div/button is never a card.
      if (String(card.tagName || '').toUpperCase() !== 'ARTICLE') return null;
      var id = String(card.getAttribute('data-machine-id') || '');
      if (!id) return null;
      var holder = holderIn(card, 'machine-hub-host');
      if (!holder) return null;
      var switchUi = coordinatorSwitchUi(kind, 'card', state) || {};
      holder.innerHTML = view.cardHtml(hubViewFor(id), {
        instanceId: id,
        name: nameFor(id),
        now: now(),
        selfInstanceId: state.selfInstanceId,
        // The self card may state the ONE observed fact the flag is for — this machine's
        // population is not configured — so a hub whose only problem is Fleet traffic setup does not
        // read as simply "Degraded". A peer row carries its own population field or nothing at all.
        populationNotConfigured: populationNotConfigured(id),
        // The coordinator facts + the live switch view (absent `switch` key ⇒ feature off).
        coordinator: switchUi.coordinator, switchView: switchUi.switchView,
      });
      return holder;
    }

    function paint(container, adapter) {
      if (adapter) state.adapter = adapter;
      if (adapter && adapter.document) state.document = adapter.document;
      var target = container || state.container;
      if (!target || typeof target.querySelectorAll !== 'function') return null;
      state.container = target;
      state.paintCount += 1;
      state.lastPaintAt = now();
      bindOnce(target);
      var cards = target.querySelectorAll('[data-machine-id]');
      for (var i = 0; i < cards.length; i += 1) paintCard(cards[i]);
      // The bottom Fleet traffic setup toolbar is not mounted any more — its form is the
      // Fleet settings section, which the page renders itself.
      // The Chrome row
      // reads the page's own `/api/hub-bridge/chrome-status` on THIS cadence — one coalesced read per
      // render, no timer of its own, and nothing at all when the module is absent (an older slice).
      var chromeDoor = (typeof globalThis !== 'undefined' && globalThis)
        ? globalThis.machineChromeDoorPaint : null;
      if (typeof chromeDoor === 'function') chromeDoor(target, adapter || null);
      // The pending-operation read rides THIS page cadence — never a timer of its own.
      resumeOperations();
      return target;
    }
    return {
      acceptMachines: acceptMachines,
      machineFor: machineFor,
      hubViewFor: hubViewFor,
      isSelf: isSelf,
      nameFor: nameFor,
      createElement: createElement,
      paint: paint,
    };
  }
  var panel = createPanelController();

  function createDialogSurface() {
    // ── delegated events: installed ONCE per container/document ─────────────────────────────────
    function bindOnce(container) {
      var owner = documentRef();
      if (owner && typeof owner.addEventListener === 'function' && !owner.__ctmMachineHubKeyBound) {
        owner.__ctmMachineHubKeyBound = true;
        owner.addEventListener('keydown', onDocumentKeydown);
        owner.addEventListener('change', onDocumentChange);
      }
      var scope = owner && typeof owner.addEventListener === 'function' ? owner : container;
      if (!scope || typeof scope.addEventListener !== 'function' || scope.__ctmMachineHubClickBound) return false;
      scope.__ctmMachineHubClickBound = true;
      scope.addEventListener('click', onClick);
      return true;
    }

    /**
     * The dialog's inputs are DOM-driven; this keeps the controller's own copy of the SAME values, so
     * a host without a live input element (a vm spec, a scripted caller) can still state the intent
     * through `setDialogIntent` and be proven by the identical code path.
     */
    function onDocumentChange(event) {
      if (!state.dialog) return false;
      var target = event && event.target;
      if (!target || typeof target.getAttribute !== 'function') return false;
      var intent = state.dialog.intent;
      var ack = target.getAttribute('data-machine-hub-ack');
      if (ack === 'offline') intent.offlineAck = target.checked === true;
      if (ack === 'local') intent.localAck = target.checked === true;
      var role = target.getAttribute('data-machine-hub-role-pick');
      if (role === 'primary') intent.primary = String(target.value || '');
      if (role === 'standby') intent.standby = String(target.value || '');
      if (target.getAttribute('name') === 'machine-hub-history' && target.checked === true) {
        intent.historyMode = String(target.value || intent.historyMode);
        // The history note, the effects "History:" line and the offline-ack row all follow
        // the radio the user just picked — they are never re-read from the persisted role.
        refreshHistorySelection();
      }
      return true;
    }

    function closestFrom(node, attribute) {
      var current = node;
      while (current) {
        if (typeof current.getAttribute === 'function' && current.getAttribute(attribute) !== null) return current;
        current = current.parentNode;
      }
      return null;
    }

    function actionOf(event) {
      var target = event && event.target;
      if (!target) return null;
      if (typeof target.closest === 'function') {
        var found = target.closest('[data-machine-hub-action]');
        if (found) return found;
      }
      return closestFrom(target, 'data-machine-hub-action');
    }

    function onClick(event) {
      var node = actionOf(event);
      if (!node) return;
      var action = String(node.getAttribute('data-machine-hub-action') || '');
      var instanceId = String(node.getAttribute('data-machine-hub-machine') || '');
      if (action === 'role') return openRoleDialog(instanceId, node);
      if (action === 'history') return openHistoryDialog(instanceId, node);
      if (action === 'preflight') return runPreflight();
      if (action === 'confirm') return commitRole();
      if (action === 'history-save') return saveHistorySetting();
      if (action === 'cancel') return closeDialog();
      if (action === 'reload') return reloadDialogFacts();
      // The coordinator switch dialog + its Cancel live in public/js/fleet-settings-view.js.
      if (action === 'coordinator' || action === 'coordinator-cancel') return coordinatorSwitchUi(kind, 'action', { action: action, instanceId: instanceId, node: node, selfHub: state.selfHub, state: state, now: now, request: seam.request, refresh: seam.refreshPage });
      return null;
    }

    function onDocumentKeydown(event) {
      if (!state.dialog) return false;
      var key = String((event && event.key) || '');
      if (key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        closeDialog();
        return true;
      }
      if (key !== 'Tab') return false;
      var ids = dialogTabbableIds(state.dialog.model);
      if (!ids.length) return false;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      var step = event.shiftKey === true ? -1 : 1;
      var index = ids.indexOf(activeFocusId(ids));
      if (index === -1) index = step === 1 ? -1 : 0;
      var next = (index + step + ids.length) % ids.length;
      focusId(ids[next]);
      return true;
    }

    function focusNodeFor(id) {
      var owner = documentRef();
      var node = owner && typeof owner.getElementById === 'function' ? owner.getElementById(id) : null;
      if (!node && state.dialog && state.dialog.overlay && typeof state.dialog.overlay.querySelector === 'function') {
        node = state.dialog.overlay.querySelector('[data-machine-hub-focus="' + id + '"]');
      }
      return node || null;
    }

    /**
     * A DISABLED control is not a tab stop: the browser silently refuses the focus, which left the trap
     * on the same control (the real run stalled on a disabled Confirm). The Confirm action is only
     * eligible once a live preflight exists — never before a preview.
     */
    function isTabbable(id) {
      var action = String(id || '').indexOf('machine-hub-action-') === 0
        ? String(id).slice('machine-hub-action-'.length)
        : '';
      var node = focusNodeFor(id);
      if (action === 'confirm' && !(state.dialog && state.dialog.confirmEnabled === true)) return false;
      // The offline acknowledgement row is HIDDEN unless Offline is the selected policy, and a
      // hidden control is not focusable — so it is not a tab stop either (the same rule as Confirm).
      if (String(id || '') === 'machine-hub-field-offline-ack' && dialogHistoryMode() !== 'offline') return false;
      if (!node) return true; // no live element to inspect (injected/unit host): keep the stop
      if (node.disabled === true) return false;
      if (typeof node.getAttribute === 'function' && node.getAttribute('aria-disabled') === 'true') return false;
      return true;
    }

    /** The dialog's tab stops in DOM order, with the controls that cannot take focus filtered out. */
    function dialogTabbableIds(model) {
      var ids = view.dialogFocusIds(model);
      var tabbable = [];
      for (var i = 0; i < ids.length; i += 1) if (isTabbable(ids[i])) tabbable.push(ids[i]);
      return tabbable;
    }

    /**
     * The control that REALLY has focus when the page can tell us — a mouse click can move focus without
     * the controller knowing. Falls back to the cached id for hosts with no live elements.
     */
    function activeFocusId(ids) {
      var owner = documentRef();
      var active = owner && owner.activeElement ? String(owner.activeElement.id || '') : '';
      if (active && ids.indexOf(active) !== -1) return active;
      return state.dialog ? String(state.dialog.focusedId || '') : '';
    }

    function focusId(id) {
      if (!state.dialog) return '';
      var node = focusNodeFor(id);
      if (node && typeof node.focus === 'function') node.focus();
      state.dialog.focusedId = id;
      return id;
    }

    // ── the dialog shell ────────────────────────────────────────────────────────────────────────

    /** Is this node actually in the document? A page repaint can leave the captured opener detached. */
    function isConnected(node) {
      if (!node) return false;
      if (typeof node.isConnected === 'boolean') return node.isConnected;
      var owner = documentRef();
      var root = owner ? owner.body || null : null;
      var current = node;
      while (current) {
        if (current === owner || (root && current === root)) return true;
        current = current.parentNode || null;
      }
      return false;
    }

    /** The stable identity of the control that opened a dialog — action + machine, never a node. */
    function openerDescriptor(node) {
      if (!node || typeof node.getAttribute !== 'function') return null;
      var action = String(node.getAttribute('data-machine-hub-action') || '');
      if (!action) return null;
      return {
        action: action,
        machineId: String(node.getAttribute('data-machine-hub-machine') || ''),
      };
    }

    /** Every hub control in the page body (the removed overlay is already out of the tree by now). */
    function hubTriggerNodes() {
      var owner = documentRef();
      var scope = owner && owner.body && typeof owner.body.querySelectorAll === 'function'
        ? owner.body
        : (owner && typeof owner.querySelectorAll === 'function' ? owner : null);
      return scope ? scope.querySelectorAll('[data-machine-hub-action]') : [];
    }

    /**
     * The CURRENT real trigger for a captured opener identity. Matching is an EXACT attribute
     * comparison on nodes the DOM returned — never a CSS selector built from a raw id, so a machine
     * id can never be re-parsed as markup or throw inside querySelector.
     */
    function currentTriggerFor(descriptor) {
      if (!descriptor) return null;
      var nodes = hubTriggerNodes();
      for (var i = 0; i < nodes.length; i += 1) {
        var node = nodes[i];
        if (!node || typeof node.getAttribute !== 'function') continue;
        if (String(node.getAttribute('data-machine-hub-action') || '') !== descriptor.action) continue;
        if (String(node.getAttribute('data-machine-hub-machine') || '') !== descriptor.machineId) continue;
        if (isConnected(node)) return node;
      }
      return null;
    }

    /** The last resort: any hub control still in the document, else the panel paint() was given. */
    function panelFocusTarget() {
      var nodes = hubTriggerNodes();
      for (var i = 0; i < nodes.length; i += 1) {
        if (isConnected(nodes[i])) return nodes[i];
      }
      return isConnected(state.container) ? state.container : null;
    }

    function focusIfAttached(node) {
      if (!node || typeof node.focus !== 'function' || !isConnected(node)) return false;
      node.focus();
      return true;
    }

    function openDialog(model, opener) {
      var owner = documentRef();
      if (!owner || typeof owner.createElement !== 'function' || !owner.body) return null;
      closeDialog();
      var overlay = createElement('div');
      overlay.className = 'machine-hub-modal';
      if (typeof overlay.setAttribute === 'function') overlay.setAttribute('data-machine-hub-modal', '');
      overlay.innerHTML = view.modalHtml(model);
      owner.body.appendChild(overlay);
      state.dialog = {
        model: model,
        overlay: overlay,
        opener: opener || (owner.activeElement || null),
        openerDescriptor: openerDescriptor(opener || (owner.activeElement || null)),
        focusedId: '',
        machineId: model.machineId || '',
        operation: model.operation || null,
        requestId: (model.operation && model.operation.requestId) || '',
        preflightId: '',
        step: 'idle',
        // The Confirm control starts DISABLED: nothing is sent before a live preflight exists.
        confirmEnabled: false,
        intent: {
          historyMode: model.historyMode || 'on-demand',
          offlineAck: false,
          localAck: false,
          primary: '',
          standby: '',
        },
      };
      var ids = view.dialogFocusIds(model);
      if (ids.length) focusId(ids[0]);
      return state.dialog;
    }

    /**
     * Give focus back to the control that opened the dialog — but only to a node that is STILL in the
     * document. `paint()` (or the page's own reload) can replace the card markup while the dialog is
     * open, leaving the captured node detached; focusing it would strand focus outside the page.
     */
    function restoreFocus(dialog) {
      if (!dialog) return null;
      if (focusIfAttached(dialog.opener)) return dialog.opener;
      var current = currentTriggerFor(dialog.openerDescriptor);
      if (focusIfAttached(current)) return current;
      var fallback = panelFocusTarget();
      if (focusIfAttached(fallback)) return fallback;
      return null;
    }

    function closeDialog() {
      var dialog = state.dialog;
      if (!dialog) return false;
      if (dialog.overlay && dialog.overlay.parentNode && typeof dialog.overlay.parentNode.removeChild === 'function') {
        dialog.overlay.parentNode.removeChild(dialog.overlay);
      }
      state.dialog = null;
      restoreFocus(dialog);
      return true;
    }

    function dialogStatus(text) {
      var message = String(text || '');
      if (state.dialog) state.dialog.status = message;
      var owner = documentRef();
      var node = owner && typeof owner.getElementById === 'function' ? owner.getElementById('machine-hub-dialog-status') : null;
      if (node) node.textContent = message;
      return message;
    }
    return {
      bindOnce: bindOnce,
      onDocumentKeydown: onDocumentKeydown,
      openDialog: openDialog,
      closeDialog: closeDialog,
      dialogStatus: dialogStatus,
    };
  }
  var dialogSurface = createDialogSurface();

  function createRoleDialogOperations() {
    // ── the role dialog: preflight -> confirm -> PUT -> pending ─────────────────────────────────
    /**
     * Resolve this page's facts for one target, then hand them to the presenter's pure model builder
     * (`view.roleDialogModel`) — the dialog's words live there, this file owns the DOM and the state.
     */
    function roleDialogModel(machineId, options) {
      var opts = options || {};
      var hub = hubViewFor(machineId);
      var history = view.historyView(hub, {});
      // A NEWLY configured role defaults to on-demand; an existing configured choice is preserved.
      var selected = opts.historyMode || (hub.configured ? history.effective : 'on-demand');
      return view.roleDialogModel({
        machineId: machineId,
        name: nameFor(machineId),
        hub: hub,
        enabled: opts.enabled === undefined ? !hub.enabled : opts.enabled === true,
        selected: selected,
        isSelf: isSelf(machineId),
      });
    }

    function openRoleDialog(instanceId, opener) {
      var id = String(instanceId || '');
      if (!id || !machineFor(id)) return null;
      var dialog = openDialog(roleDialogModel(id), opener);
      if (dialog) dialog.machineId = id;
      // The row's own visibility is controller state, not only a markup attribute, so a host whose
      // document resolves ids (a vm spec, or a re-render) sees the same answer the markup declared.
      syncOfflineAckRow();
      return dialog;
    }

    /**
     * "History settings…" opens the HISTORY-ONLY dialog (presenter
     * `historyDialogModel`) — never the promote/demote dialog with a new title. The selection rule is
     * the role dialog's own, and the role it sends back is the CURRENT one, unchanged.
     */
    function openHistoryDialog(instanceId, opener) {
      var id = String(instanceId || '');
      if (!id || !machineFor(id)) return null;
      var hub = hubViewFor(id);
      var history = view.historyView(hub, {});
      var model = view.historyDialogModel({
        machineId: id,
        name: nameFor(id),
        hub: hub,
        selected: hub.configured ? history.effective : 'on-demand',
      });
      var dialog = openDialog(model, opener);
      syncOfflineAckRow();
      return dialog;
    }

    function dialogCheckbox(attribute) {
      var owner = documentRef();
      var node = owner && typeof owner.getElementById === 'function' ? owner.getElementById('machine-hub-field-' + attribute) : null;
      if (node) return node.checked === true;
      if (!state.dialog) return false;
      return attribute === 'offline-ack' ? state.dialog.intent.offlineAck === true : state.dialog.intent.localAck === true;
    }

    function dialogHistoryMode() {
      var owner = documentRef();
      for (var i = 0; i < view.HISTORY_MODES.length; i += 1) {
        var mode = view.HISTORY_MODES[i];
        var node = owner && typeof owner.getElementById === 'function' ? owner.getElementById('machine-hub-field-history-' + mode) : null;
        if (node && node.checked === true) return mode;
      }
      return (state.dialog && state.dialog.intent && state.dialog.intent.historyMode)
        || (state.dialog && state.dialog.model && state.dialog.model.historyMode) || 'on-demand';
    }

    /** Scripted intent for hosts without live inputs; the DOM values always win when they exist. */
    function setDialogIntent(patch) {
      if (!state.dialog) return null;
      var source = patch || {};
      for (var prop in source) {
        if (Object.prototype.hasOwnProperty.call(source, prop)) state.dialog.intent[prop] = source[prop];
      }
      return state.dialog.intent;
    }

    /** The intent this dialog would send — one pure function, so the test can prove the exact body. */
    function dialogIntent() {
      if (!state.dialog) return null;
      var hub = hubViewFor(state.dialog.machineId);
      var historyMode = dialogHistoryMode();
      var offlineAck = dialogCheckbox('offline-ack');
      var localAck = dialogCheckbox('local-ack');
      return {
        machineId: state.dialog.machineId,
        enabled: state.dialog.model.enabled === true,
        historyMode: historyMode,
        expectedRevision: hub.revision,
        acknowledgeLocalOnly: localAck === true,
        offlineAcknowledged: offlineAck === true,
      };
    }

    function runPreflight() {
      var intent = dialogIntent();
      if (!intent) return Promise.resolve(false);
      if (intent.historyMode === 'offline' && intent.offlineAcknowledged !== true) {
        dialogStatus('Tick the offline acknowledgement before previewing offline copies.');
        return Promise.resolve(false);
      }
      // A NEW preview mints a NEW commit id. The old id belonged to the OLD intent, so it is
      // dropped here; a retry of the SAME commit (no new preview) still reuses its id in commitRole().
      if (state.dialog) state.dialog.requestId = '';
      var paths = machineHubControlsPaths(intent.machineId, isSelf(intent.machineId));
      var body = view.roleRequest(hubViewFor(intent.machineId), {
        enabled: intent.enabled,
        historyMode: intent.historyMode,
        expectedRevision: intent.expectedRevision,
        acknowledgeLocalOnly: intent.acknowledgeLocalOnly,
      });
      state.dialog.step = 'preflighting';
      dialogStatus('Asking the target to preview this change…');
      return request(paths.preflight, { method: 'POST', body: body }).then(function (result) {
        if (!state.dialog) return false;
        if (!result.ok) return renderPreflightFailure(result);
        var data = safeFields(result);
        state.dialog.preflightId = String(data.preflightId || '');
        state.dialog.step = 'previewed';
        state.dialog.preview = data;
        dialogStatus('Previewed — confirm to apply, or reload to re-read the facts.');
        renderEffects(data.effects, data);
        setConfirmEnabled(!!state.dialog.preflightId);
        return true;
      });
    }

    function renderPreflightFailure(result) {
      var code = payloadCode(result);
      var fields = safeFields(result);
      state.dialog.step = 'refused';
      var failure = view.channelFailure(code, fields);
      dialogStatus(failure.title + ' — ' + failure.detail);
      var blockers = fields.coordinatorBlockers;
      renderEffectsHtml(view.channelHtml(failure, settingsUrlFor(state.dialog.machineId, fields))
        + (code === 'coordinator_assignment_required'
          ? view.blockerHtml(blockers, {})
          : ''));
      setConfirmEnabled(false);
      return false;
    }

    function settingsUrlFor(instanceId, fields) {
      var machine = machineFor(instanceId) || {};
      var owner = documentRef();
      var baseOrigin = '';
      try {
        baseOrigin = String((owner && owner.location && owner.location.origin) || '');
      } catch (error) {
        baseOrigin = '';
      }
      return view.safeSettingsUrl(machine, {
        settingsUrl: fields && fields.settingsUrl,
        baseOrigin: baseOrigin,
        trustedOrigins: [],
      });
    }

    function effectsHost() {
      var owner = documentRef();
      return owner && typeof owner.getElementById === 'function' ? owner.getElementById('machine-hub-dialog-effects') : null;
    }

    function renderEffectsHtml(html) {
      var host = effectsHost();
      if (host) host.innerHTML = html;
      if (state.dialog) state.dialog.effectsHtml = html;
      return html;
    }

    /** The note, the effects History line and the ack row all follow the SELECTION. */
    function historySelection() {
      var hub = hubViewFor(state.dialog ? state.dialog.machineId : '');
      return view.historyView({ historyMode: dialogHistoryMode(), configured: hub.configured }, {});
    }

    /** The setup note states ONE true, user-level fact — the presenter owns the wording. */
    function setupNoteFor(machineId) {
      return view.setupNote({ populationConfigured: !populationNotConfigured(machineId) });
    }

    /** The acknowledgement row is hidden (and so not focusable) unless Offline is selected. */
    function syncOfflineAckRow() {
      var owner = documentRef();
      var node = owner && typeof owner.getElementById === 'function'
        ? owner.getElementById('machine-hub-field-offline-ack-row')
        : null;
      var hidden = dialogHistoryMode() !== 'offline';
      if (node) {
        node.hidden = hidden;
        // The attribute alone is not enough: `.machine-hub-choice` sets `display: block`, an AUTHOR
        // declaration the UA `[hidden]` rule cannot outrank. The inline style is the one declaration
        // no stylesheet beats, so the row really leaves the page (and with it the focus order).
        if (node.style && typeof node.style === 'object') node.style.display = hidden ? 'none' : '';
      }
      return !!(node && node.hidden === false);
    }

    /** Re-render the history note, and a rendered preview's History line, from the selection. */
    function refreshHistorySelection() {
      if (!state.dialog) return false;
      var owner = documentRef();
      var noteNode = owner && typeof owner.getElementById === 'function'
        ? owner.getElementById('machine-hub-dialog-history-note')
        : null;
      if (noteNode) noteNode.textContent = historySelection().note;
      syncOfflineAckRow();
      // A preview already on screen is a LIVE preview: its History line follows the radio too.
      if (state.dialog.preview) renderEffects(state.dialog.preview.effects, state.dialog.preview);
      return true;
    }

    function renderEffects(effects, preflight) {
      var machineId = state.dialog ? state.dialog.machineId : '';
      // The presenter builds the whole panel from these resolved facts —
      // a PROMOTION omits the rows that cannot change its outcome, and the History line is the
      // SELECTED policy (the same view the note above the radios came from).
      return renderEffectsHtml(view.effectsPanel(effects, {
        promotion: !!(state.dialog && state.dialog.model.enabled === true),
        setupRequired: !!(preflight && preflight.setupRequired),
        setupNote: setupNoteFor(machineId),
        blockers: preflight && preflight.effects && preflight.effects.coordinatorBlockers,
        historyLabel: historySelection().label,
      }));
    }

    /** The footer action by its stable literal id, or null on a host that has no live document. */
    function dialogActionNode(id) {
      var owner = documentRef();
      return owner && typeof owner.getElementById === 'function' ? owner.getElementById(id) : null;
    }

    function setConfirmEnabled(enabled) {
      var node = dialogActionNode('machine-hub-action-confirm');
      if (node) {
        // The Confirm control is NEVER a bare `disabled` button — that swallows the click with no
        // feedback. It stays discoverable/focusable-reachable and announces itself inert via
        // aria-disabled, while isTabbable() keeps it out of the focus cycle until a live preview exists.
        node.disabled = false;
        if (typeof node.removeAttribute === 'function') node.removeAttribute('disabled');
        if (typeof node.setAttribute === 'function') node.setAttribute('aria-disabled', enabled === true ? 'false' : 'true');
      }
      if (state.dialog) state.dialog.confirmEnabled = enabled === true;
      return enabled === true;
    }

    function commitRole() {
      if (!state.dialog) return Promise.resolve(false);
      var intent = dialogIntent();
      var preflightId = state.dialog.preflightId;
      if (!preflightId) {
        dialogStatus('Preview the effects first — nothing has been sent.');
        return Promise.resolve(false);
      }
      var paths = machineHubControlsPaths(intent.machineId, isSelf(intent.machineId));
      // The request id is generated ONCE per operation and REUSED on every retry of the same intent,
      // so the target replays its own operation instead of minting a second effect.
      if (!state.dialog.requestId) state.dialog.requestId = String(uuid());
      var body = {
        preflightId: preflightId,
        requestId: state.dialog.requestId,
        expectedRevision: intent.expectedRevision,
      };
      state.dialog.step = 'committing';
      dialogStatus('Applying… a saved configuration is PENDING until the target reports readiness.');
      var dialog = state.dialog;
      return request(paths.commit, { method: 'PUT', body: body }).then(function (result) {
        if (!state.dialog || state.dialog !== dialog) return false;
        // AN AMBIGUOUS ANSWER (no HTTP status AND no business code: a dropped connection, an aborted
        // socket) proves nothing about the target, so the ONE safe move is to READ the operation this
        // request id already owns — never to send a second intent. A refusal that names its code is a
        // refusal, and is handled below.
        if (!result.ok && !Number(result.status) && !payloadCode(result)) {
          state.dialog.step = 'ambiguous';
          dialogStatus('The response was lost — reading the operation this request id already owns instead of sending it again.');
          registerOperation({ machineId: intent.machineId, requestId: state.dialog.requestId });
          return readOperation(state.dialog.requestId, intent.machineId, { immediate: true }).then(function (record) {
            if (record && record.state !== 'unknown' && state.dialog) {
              dialogStatus('Operation ' + record.state + ' — this request id still owns it; nothing was sent twice.');
            }
            return false;
          });
        }
        if (!result.ok) {
          var code = payloadCode(result);
          if (code === 'role_revision_conflict' || code === 'preflight_stale' || code === 'population_revision_conflict') {
            // A stale fact NEVER auto-commits AND is never laundered into a fresh preview. The
            // refusal is rendered, the ids are dropped, Confirm stays inert, and the dialog WAITS for
            // an explicit Preview click — the old auto-runPreflight produced the identical "Previewed"
            // line, which is exactly the dead-button bug this fixes.
            state.dialog.preflightId = '';
            state.dialog.requestId = '';
            setConfirmEnabled(false);
            // The refusal renderer paints the target's own coded failure (and sets step='refused' and
            // its own status); the STALE line and step are written AFTER it, so the last word the user
            // reads is the reason plus the next step, not the generic channel title.
            renderPreflightFailure(result);
            state.dialog.step = 'stale';
            dialogStatus(view.STALE_TEXT[code] || view.STALE_TEXT.preflight_stale);
            return refreshPage().then(function () { return false; });
          }
          return renderPreflightFailure(result);
        }
        var data = safeFields(result);
        state.dialog.step = 'pending';
        // The dialog is visibly DONE. The status names the outcome in the user's own terms, and
        // the actions that could send a SECOND intent are hidden; Cancel becomes Close.
        // The history dialog never changed the role, so its outcome sentence names the
        // policy it saved — the role sentence would claim a promotion/demotion that did not happen.
        var savedLine = state.dialog.model.historyOnly === true
          ? view.historySavedLine({ name: nameFor(intent.machineId), historyMode: intent.historyMode })
          : view.savedLine({ name: nameFor(intent.machineId), enabled: intent.enabled === true });
        state.dialog.savedLine = savedLine;
        dialogStatus(savedLine);
        var preflightButton = dialogActionNode('machine-hub-action-preflight');
        if (preflightButton) preflightButton.hidden = true;
        var confirmButton = dialogActionNode('machine-hub-action-confirm');
        if (confirmButton) confirmButton.hidden = true;
        // The hidden Confirm is not a tab stop either — Tab must never land on an invisible control.
        setConfirmEnabled(false);
        var cancelButton = dialogActionNode('machine-hub-action-cancel');
        if (cancelButton) cancelButton.textContent = 'Close';
        registerOperation({
          machineId: intent.machineId,
          requestId: state.dialog.requestId,
          operation: data.operation,
        });
        // The ONE immediate read the 202 answer allows; later reads ride the page cadence. That read
        // writes its OWN operation line into the status (its request id matches), so the SAVED outcome
        // is recomposed afterwards: the saved sentence, then the operation state when we have one.
        return readOperation(state.dialog.requestId, intent.machineId, { immediate: true }).then(function () {
          var recomposed = recomposeSaved(savedLine);
          // The page refresh runs ONCE, after the operation read — and the saved outcome is
          // re-asserted after it, so a repaint of the status line can never bury it.
          return refreshPage().then(function () {
            if (state.dialog) dialogStatus(recomposed);
            return true;
          });
        });
      });
    }

    /** The saved sentence leads; a status the operation read wrote rides after it, never instead. */
    function recomposeSaved(savedLine) {
      if (!state.dialog) return savedLine;
      var line = view.savedStatus(savedLine, state.dialog.status);
      dialogStatus(line);
      return line;
    }

    /**
     * The history dialog's ONE action — the SAME role contract the promote/demote
     * dialog uses. `view.roleRequest` builds the body with `enabled` at its CURRENT value (the role is
     * unchanged), the preflight POST takes the same path, and the commit reuses `commitRole` (its
     * stale/ambiguous/request-id handling included).
     */
    function saveHistorySetting() {
      if (!state.dialog) return Promise.resolve(false);
      if (state.dialog.step === 'preflighting' || state.dialog.step === 'committing') return Promise.resolve(false);
      return runPreflight().then(function (previewed) {
        return previewed === true ? commitRole() : false;
      });
    }

    function reloadDialogFacts() {
      if (!state.dialog) return Promise.resolve(false);
      state.dialog.preflightId = '';
      state.dialog.requestId = '';
      setConfirmEnabled(false);
      dialogStatus('Reloading the facts from this page\'s own batch read…');
      return refreshPage().then(function () {
        if (state.dialog) dialogStatus('Facts reloaded — preview the effects again.');
        return true;
      });
    }
    return {
      openRoleDialog: openRoleDialog,
      openHistoryDialog: openHistoryDialog,
      dialogHistoryMode: dialogHistoryMode,
      setDialogIntent: setDialogIntent,
      dialogIntent: dialogIntent,
      runPreflight: runPreflight,
      settingsUrlFor: settingsUrlFor,
      renderEffectsHtml: renderEffectsHtml,
      commitRole: commitRole,
      saveHistorySetting: saveHistorySetting,
      reloadDialogFacts: reloadDialogFacts,
      syncOfflineAckRow: syncOfflineAckRow,
      refreshHistorySelection: refreshHistorySelection,
    };
  }
  var roleOps = createRoleDialogOperations();

  function createOperationReads() {
    // ── pending operations: coalesced, one in-flight read per operation ─────────────────────────
    function registerOperation(entry) {
      var requestId = String((entry && entry.requestId) || '');
      if (!requestId) return null;
      var op = view.operationView(entry.operation, {});
      var record = state.operations[requestId] || {};
      state.operations[requestId] = {
        machineId: String((entry && entry.machineId) || record.machineId || ''),
        requestId: requestId,
        state: op.state,
        terminal: op.terminal,
        reason: op.reason,
        inflight: record.inflight === true,
        reads: Number(record.reads) || 0,
        immediateReads: Number(record.immediateReads) || 0,
      };
      return state.operations[requestId];
    }

    function pendingOperations() {
      var out = [];
      var keys = Object.keys(state.operations);
      for (var i = 0; i < keys.length; i += 1) {
        var record = state.operations[keys[i]];
        if (record && record.terminal !== true) out.push(record);
      }
      return out;
    }

    function readOperation(requestId, machineId, options) {
      var opts = options || {};
      var record = state.operations[requestId];
      if (!record) return Promise.resolve(null);
      if (record.inflight && opts.immediate !== true) return Promise.resolve(null);
      if (record.terminal === true) return Promise.resolve(record);
      record.inflight = true;
      if (opts.immediate === true) record.immediateReads += 1;
      var paths = machineHubControlsPaths(machineId, isSelf(machineId));
      return request(paths.operation(requestId), { method: 'GET' }).then(function (result) {
        record.inflight = false;
        record.reads += 1;
        if (!result.ok) return record;
        var op = view.operationView(safeFields(result).operation, {});
        record.state = op.state;
        record.terminal = op.terminal;
        record.reason = op.reason;
        record.error = op.error;
        if (state.dialog && state.dialog.requestId === requestId) {
          // A degraded operation's REASON is a server code — the line is the map's sentence.
          var line = op.terminal
            ? 'Operation ' + op.label + (op.reason ? ' — ' + view.plainReason(op.reason) : '')
            : 'Operation ' + op.label + ' — still in progress; a degraded operation stays visible until the target reports readiness.';
          // Once the change is saved, the saved sentence LEADS every later operation read, so a
          // page-cadence repaint cannot bury the outcome the user just produced.
          var saved = String(state.dialog.savedLine || '');
          dialogStatus(saved ? saved + ' ' + line : line);
        }
        return record;
      });
    }

    /** The page cadence's own read pass. One in-flight read per operation; nothing scheduled. */
    function resumeOperations() {
      var pending = pendingOperations();
      for (var i = 0; i < pending.length; i += 1) {
        if (pending[i].inflight !== true) readOperation(pending[i].requestId, pending[i].machineId, {});
      }
      return pending.length;
    }
    return {
      registerOperation: registerOperation,
      pendingOperations: pendingOperations,
      readOperation: readOperation,
      resumeOperations: resumeOperations,
    };
  }
  var reads = createOperationReads();

  function createPopulationSetup() {
    // ── Fleet traffic setup: the population configuration ────────────────────────────────
    function selectedCoordinatorIds() {
      var owner = documentRef();
      var ids = [];
      function valueOf(id) {
        var node = owner && typeof owner.getElementById === 'function' ? owner.getElementById(id) : null;
        return node && typeof node.value === 'string' ? String(node.value) : '';
      }
      var intent = (state.dialog && state.dialog.intent) || {};
      var primary = valueOf('machine-hub-field-primary') || String(intent.primary || '');
      var standby = valueOf('machine-hub-field-standby') || String(intent.standby || '');
      if (primary) ids.push(primary);
      if (standby) ids.push(standby);
      return ids;
    }

    /**
     * The EXACT `population-configuration.set` body: row CAS revision + the constant assignment.
     * `explicitIds` lets the Fleet settings section post the Main machine (+ optional Backup)
     * through this SAME builder, so every surface agrees on the request shape. Fleet settings is the
     * only caller and always passes the chosen ids; with no argument the controller's own
     * `selectedCoordinatorIds()` answer is used.
     */
    function configRequestBody(explicitIds) {
      var population = view.populationView(state.selfHub, {});
      var plan = view.coordinatorPlan(Array.isArray(explicitIds) ? explicitIds : selectedCoordinatorIds());
      if (!plan.ok) return { ok: false, reason: plan.reason };
      var sameAsCurrent = population.configured
        && String(population.coordinatorIds.join(',')) === String(plan.coordinatorIds.join(','));
      var assignment = {
        poolId: population.poolId,
        authorityId: sameAsCurrent && population.authorityId ? population.authorityId : String(uuid()),
        revision: sameAsCurrent && population.assignmentRevision ? population.assignmentRevision
          : (population.assignmentRevision ? population.assignmentRevision + 1 : 1),
        coordinatorIds: plan.coordinatorIds,
      };
      return {
        ok: true,
        expectedRevision: population.revision === null ? 0 : population.revision,
        assignment: assignment,
        fingerprint: view.configFingerprint(assignment),
      };
    }
    return {
      configRequestBody: configRequestBody,
    };
  }
  var population = createPopulationSetup();

  // ── the names the sections above publish, re-bound to the identical function objects ────────
  var request = seam.request;
  var payloadCode = seam.payloadCode;
  var refreshPage = seam.refreshPage;
  var safeFields = seam.safeFields;
  var acceptMachines = panel.acceptMachines;
  var machineFor = panel.machineFor;
  var hubViewFor = panel.hubViewFor;
  var isSelf = panel.isSelf;
  var nameFor = panel.nameFor;
  var createElement = panel.createElement;
  var paint = panel.paint;
  var bindOnce = dialogSurface.bindOnce;
  var onDocumentKeydown = dialogSurface.onDocumentKeydown;
  var openDialog = dialogSurface.openDialog;
  var closeDialog = dialogSurface.closeDialog;
  var dialogStatus = dialogSurface.dialogStatus;
  var openRoleDialog = roleOps.openRoleDialog;
  var openHistoryDialog = roleOps.openHistoryDialog;
  var dialogHistoryMode = roleOps.dialogHistoryMode;
  var setDialogIntent = roleOps.setDialogIntent;
  var dialogIntent = roleOps.dialogIntent;
  var runPreflight = roleOps.runPreflight;
  var settingsUrlFor = roleOps.settingsUrlFor;
  var renderEffectsHtml = roleOps.renderEffectsHtml;
  var commitRole = roleOps.commitRole;
  var saveHistorySetting = roleOps.saveHistorySetting;
  var reloadDialogFacts = roleOps.reloadDialogFacts;
  var refreshHistorySelection = roleOps.refreshHistorySelection;
  var registerOperation = reads.registerOperation;
  var pendingOperations = reads.pendingOperations;
  var readOperation = reads.readOperation;
  var resumeOperations = reads.resumeOperations;
  var configRequestBody = population.configRequestBody;

  return {
    kind: kind,
    state: function () { return state; },
    dialog: function () { return state.dialog; },
    acceptMachines: acceptMachines,
    paint: paint,
    machineFor: machineFor,
    hubViewFor: hubViewFor,
    openRoleDialog: openRoleDialog,
    openHistoryDialog: openHistoryDialog,
    closeDialog: closeDialog,
    runPreflight: runPreflight,
    confirmRole: commitRole,
    saveHistorySetting: saveHistorySetting,
    reloadDialogFacts: reloadDialogFacts,
    dialogIntent: dialogIntent,
    setDialogIntent: setDialogIntent,
    dialogHistoryMode: dialogHistoryMode,
    configRequestBody: configRequestBody,
    resumeOperations: resumeOperations,
    readOperation: readOperation,
    pendingOperations: pendingOperations,
    onDocumentKeydown: onDocumentKeydown,
    bindOnce: bindOnce,
  };
}

// ── the per-kind singletons the parents' two guarded hooks call ─────────────────────────────────
var MACHINE_HUB_PAGES = {};

function machineHubControlsFor(kind, deps) {
  var key = String(kind || 'desktop');
  if (!MACHINE_HUB_PAGES[key]) {
    var merged = {};
    var source = deps || {};
    for (var prop in source) if (Object.prototype.hasOwnProperty.call(source, prop)) merged[prop] = source[prop];
    merged.kind = key;
    // The presenter is the only module this file needs; both are loaded before either parent.
    if (typeof MACHINE_HUB_PRESENTER !== 'undefined') merged.presenter = MACHINE_HUB_PRESENTER;
    MACHINE_HUB_PAGES[key] = machineHubControlsCreate(merged);
  }
  return MACHINE_HUB_PAGES[key];
}

/** Hook 1 (one existing line per load path): adopt the batch read and hand the SAME rows back. */
function machineHubControlsAccept(kind, listData, adapter) {
  var controller = machineHubControlsFor(kind, adapter || {});
  return controller.acceptMachines(listData, adapter || null);
}

/** Hook 2 (ONE added line after the page's own render): paint the role sections + setup toolbar. */
function machineHubControlsPaint(kind, container, adapter) {
  var controller = machineHubControlsFor(kind, adapter || {});
  return controller.paint(container, adapter || null);
}

function machineHubControlsReset(kind) {
  if (kind) delete MACHINE_HUB_PAGES[String(kind)];
  else MACHINE_HUB_PAGES = {};
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    create: machineHubControlsCreate,
    forPage: machineHubControlsFor,
    acceptMachines: machineHubControlsAccept,
    paint: machineHubControlsPaint,
    reset: machineHubControlsReset,
    paths: machineHubControlsPaths,
    requestTimeoutMs: MACHINE_HUB_REQUEST_TIMEOUT_MS,
  };
}

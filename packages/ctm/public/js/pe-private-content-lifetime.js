'use strict';

(function exposePePrivateContentLifetime(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PEPrivateContentLifetime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  const UNAVAILABLE_CODE = 'private_scope_unavailable';
  const STALE_STATUS = 499;
  const CLEANUP_PHASES = new Set([
    'abort_failed', 'timer_clear_failed', 'abort_listener_remove_failed', 'response_cancel_failed', 'pane_clear_failed',
  ]);
  const EDITOR_TARGET_IDS = [
    'pe-meta-bar', 'pe-editor-toolbar', 'pe-editor-wrapper', 'pe-editor-empty',
    'pe-prompt-title-input', 'pe-prompt-context-type', 'pe-lifecycle-select',
    'pe-editor', 'pe-star-btn', 'pe-md-input', 'pe-prompt-search', 'pe-status-saved', 'pe-tags-input', 'pe-tag-input',
    'qp-prompt-select',
  ];
  const EDITOR_TIMER_SLOTS = new Set(['saveTimeout', 'saveRetryTimer']);
  const PANE_ACTION_KINDS = new Set([
    'conversationsLoad', 'conversationsImport', 'backupsLoad', 'backupsMutation',
  ]);
  const PANE_ACTION_PARENTS = Object.freeze({
    conversationsLoad: new Set(['conversationsImport', 'conversationsLoad']),
    backupsLoad: new Set(['backupsMutation', 'backupsLoad']),
  });

  // Backup-row rendering lives in its own module (file-size ratchet); prefer the CommonJS
  // export under Node and the global UMD export in the browser.
  function loadBackupView() {
    if (typeof module === 'object' && module.exports && typeof require === 'function') {
      return require('./pe-private-backup-view');
    }
    return typeof globalThis !== 'undefined' ? globalThis.PEPrivateBackupView : undefined;
  }

  // The bootstrap loaders (fetchBootstrapJson, contextCurrent and the settings/harvest/pattern/
  // domain/folder/prompt loads) live in their own module (file-size ratchet), the same UMD-sibling
  // pattern as the backup view above; prefer the CommonJS export under Node and the global UMD
  // export in the browser. They own no state: create() hands them the closure names they read.
  function loadContentLoaders() {
    if (typeof module === 'object' && module.exports && typeof require === 'function') {
      return require('./pe-private-content-loaders');
    }
    return typeof globalThis !== 'undefined' ? globalThis.PEPrivateContentLoaders : undefined;
  }

  function safeError(code = UNAVAILABLE_CODE) {
    const error = new Error('Prompt Editor content is temporarily unavailable');
    error.code = code;
    error.status = STALE_STATUS;
    return error;
  }

  // The muted status block above the PE list — one line per member whose status is
  // not `ok` (`''` when all answered). Local to this module (the Recent pane's copy is a different
  // surface: it owns the ⓘ icon there).
  // One line per group, the SAME grouping as the
  // Recent pane — members that share a (machine_name, status) pair collapse into one line carrying a
  // " (N instances)" suffix, so two registry rows advertising one display name stop printing twice.
  function fleetStatusBlocks(machines, escape) {
    const groups = new Map();
    for (const machine of Array.isArray(machines) ? machines : []) {
      if (!machine || machine.status === 'ok') continue;
      const rawName = String(machine.machine_name || machine.machine_id || '');
      const name = escape(rawName);
      let text;
      if (machine.status === 'stale') text = `${name}: showing its list from ${fleetAgeText(machine.as_of)} ago`;
      else if (machine.status === 'timeout') text = `${name} didn't answer in time — its sessions are missing`;
      else if (machine.status === 'error') text = `${name} returned an error — its sessions are missing`;
      else text = `${name} is unreachable — its sessions are missing`;
      const key = `${rawName}\u0000${machine.status}`;
      const seen = groups.get(key);
      if (seen) seen.count += 1;
      else groups.set(key, { text, count: 1 });
    }
    const blocks = [...groups.values()].map((group) => (group.count > 1 ? `${group.text} (${group.count} instances)` : group.text));
    return blocks.length ? `<div class="pe-fleet-status" role="status">${blocks.map((block) => `<div>${block}</div>`).join('')}</div>` : '';
  }

  /** `<age>` bucket for the stale line; `asOf` is the envelope's epoch-ms `as_of`. */
  function fleetAgeText(asOf, now = Date.now()) {
    const seconds = Math.floor((Number(now) - Number(asOf)) / 1000);
    if (!Number.isFinite(seconds) || seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
    return `${Math.floor(seconds / 86400)}d`;
  }

  function cancelBody(response, owner, reportFailure) {
    try {
      if (response && response.body && response.body.locked) return true;
      const cancellation = response && response.body && response.body.cancel();
      if (cancellation && typeof cancellation.catch === 'function') {
        cancellation.catch(() => reportFailure(owner, 'response_cancel_failed'));
      }
    } catch (_) {
      reportFailure(owner, 'response_cancel_failed');
      return false;
    }
    return true;
  }

  function create(options = {}) {
    const win = options.window || (typeof window !== 'undefined' ? window : globalThis);
    const getAccess = options.getAccess;
    const getPreferenceOwner = options.getPreferenceOwner;
    const state = options.state;
    const doc = options.document || win.document;
    const api = options.api;
    const reliability = options.reliability || win.CTMNetReliability;
    const fetchFn = options.fetchFn || (typeof win.fetch === 'function' ? win.fetch.bind(win) : null);
    const renderFolders = options.renderFolderTree;
    const renderPrompts = options.renderPromptList;
    const invalidateSearch = options.invalidateSearchCache;
    const reportCleanupFailure = options.reportCleanupFailure;
    const editorActions = options.editorActions || {};
    const applySettingsZoom = options.applySettingsZoom;
    const applySettingsFont = options.applySettingsFont;
    const defaultFont = options.defaultFont || "'Courier New', Courier, monospace";
    const escapeHtml = options.escapeHtml || (value => String(value));
    const formatTimeAgo = options.formatTimeAgo || (() => 'unavailable');
    const refreshPrompts = options.loadPrompts;
    const backupView = loadBackupView().createBackupView({ doc, win, verifyActionContext, claimPanePublication });
    // Built once, like the backup view above: the loaders hold no state of their own, they read the
    // owner/lease helpers and the page bindings through the object they are handed here.
    const contentLoaders = loadContentLoaders().createContentLoaders({
      api, applySettingsFont, applySettingsZoom, bootstrapCurrent, captureOwner, defaultFont, doc, escapeHtml,
      fetchJson, formatTimeAgo, getPreferenceOwner, invalidateSearch, isCurrent, latest, makeController,
      refreshPrompts, renderFolders, renderPrompts, state, verify,
    });
    const owners = new WeakMap();
    const panePublicationOwners = new WeakMap();
    let activeOwner = null;
    let activeEditorView = null;

    if (typeof getAccess !== 'function' || typeof api !== 'function' || !state
        || !reliability || typeof reliability.create !== 'function'
        || typeof fetchFn !== 'function') {
      throw new TypeError('Prompt Editor content lifetime dependencies are unavailable');
    }

    function isCurrent(owner) {
      if (!owner || owner.retired) return false;
      try {
        return getAccess() === owner.access
          && owner.access.capture() === owner.lease
          && owner.access.isCurrent(owner.lease);
      } catch (_) { return false; }
    }

    function noteCleanupFailure(owner, phase) {
      if (!CLEANUP_PHASES.has(phase) || owner.reportedCleanupPhases.has(phase)) return;
      owner.reportedCleanupPhases.add(phase);
      owner.cleanupFailureCount += 1;
      if (typeof reportCleanupFailure !== 'function') return;
      try { reportCleanupFailure(phase); }
      catch (_) { owner.cleanupReporterFailureCount += 1; }
    }

    function clearBootstrapRetry(owner) {
      const bootstrap = owner && owner.bootstrap;
      const timer = bootstrap && bootstrap.retryTimer;
      if (!timer) return false;
      bootstrap.retryTimer = null;
      try { win.clearTimeout(timer.handle); }
      catch (_) { noteCleanupFailure(owner, 'timer_clear_failed'); }
      return true;
    }

    function clearDelay(owner, record) {
      if (!owner.delays.has(record)) return;
      try {
        if (record.timer !== null) win.clearTimeout(record.timer);
      } catch (_) {
        noteCleanupFailure(owner, 'timer_clear_failed');
      } finally {
        owner.delays.delete(record);
        if (record.controller && record.onAbort) {
          try { record.controller.signal.removeEventListener('abort', record.onAbort); }
          catch (_) { noteCleanupFailure(owner, 'abort_listener_remove_failed'); }
        }
        record.reject(safeError('private_scope_invalidated'));
      }
    }

    function clearPanePublications(owner) {
      for (const [node, id] of owner.publishedPaneNodes) {
        try {
          const current = doc.getElementById(id);
          if (panePublicationOwners.get(node) !== owner) continue;
          panePublicationOwners.delete(node);
          if (current !== node) continue;
          if (id === 'pe-backup-status') node.textContent = '';
          else node.innerHTML = '';
        } catch (_) {
          if (panePublicationOwners.get(node) === owner) panePublicationOwners.delete(node);
          noteCleanupFailure(owner, 'pane_clear_failed');
        }
      }
      owner.publishedPaneNodes.clear();
    }

    function retire(owner) {
      if (!owner || owner.retired) return;
      owner.retired = true;
      if (activeOwner === owner) activeOwner = null;
      clearPanePublications(owner);
      clearBootstrapRetry(owner);
      clearEditorTimers(owner);
      for (const operation of owner.saveOperations) {
        operation.finished = true;
        operation.payload = null;
        operation.context = null;
        if (state.saveOperation === operation) {
          state.saveOperation = null;
          state.saveInFlight = false;
        }
      }
      owner.saveOperations.clear();
      owner.currentSaveOperation = null;
      owner.latestEditorSaveContext = null;
      owner.bootstrap.done = false;
      owner.bootstrap.generation = ++owner.generations.bootstrap;
      owner.bootstrap.promise = null;
      owner.bootstrap.promiseGeneration = 0;
      for (const controller of owner.controllers) {
        try { controller.abort(); }
        catch (_) { noteCleanupFailure(owner, 'abort_failed'); }
      }
      owner.controllers.clear();
      for (const response of owner.responses) cancelBody(response, owner, noteCleanupFailure);
      owner.responses.clear();
      for (const delay of [...owner.delays]) clearDelay(owner, delay);
      if (owner.editorView && activeEditorView === owner.editorView) clearOwnedEditorView(owner.editorView);
    }

    function bootstrapCurrent(context) {
      if (!context || !context.owner || context.owner.retired) return false;
      const owner = context.owner;
      return isCurrent(owner)
        && owner.generations.bootstrap === context.sequence
        && owner.bootstrap.generation === context.sequence;
    }

    function captureOwner(kind, bootstrapContext = null) {
      if (bootstrapContext) {
        if (!bootstrapCurrent(bootstrapContext)) throw safeError('private_scope_invalidated');
        const owner = bootstrapContext.owner;
        return { owner, sequence: ++owner.generations[kind], bootstrapContext };
      }
      let access;
      let lease;
      try {
        access = getAccess();
        lease = access && access.capture();
      } catch (_) { throw safeError(); }
      if (!access || !lease || typeof access.verifyCurrent !== 'function'
          || typeof access.isCurrent !== 'function'
          || typeof access.registerDisposer !== 'function') throw safeError();

      let owner = owners.get(lease);
      if (owner && (owner.access !== access || owner.retired)) throw safeError('private_scope_invalidated');
      if (activeOwner && activeOwner !== owner) retire(activeOwner);
      if (!owner) {
        owner = {
          access, lease, retired: false, controllers: new Set(), responses: new Set(), delays: new Set(),
          generations: { folders: 0, prompts: 0, actions: 0, conversationsLoad: 0,
            conversationsImport: 0, backupsLoad: 0, backupsMutation: 0, bootstrap: 0, bootstrapSettings: 0,
            bootstrapHarvest: 0, bootstrapPatterns: 0, bootstrapDomain: 0,
            editorOpen: 0, editorSave: 0 },
          bootstrap: { generation: 0, done: false, promise: null, promiseGeneration: 0,
            retryCount: 0, retryTimer: null, retryLaunchFailures: 0, errorHandlerFailures: 0 },
          editorTimers: new Map(), saveOperations: new Set(), currentSaveOperation: null,
          editorView: null, latestEditorSaveContext: null,
          editorTimerFailures: 0, editorTimerLaunchFailures: 0,
          cleanupFailureCount: 0,
          publishedPaneNodes: new Map(),
          cleanupReporterFailureCount: 0, reportedCleanupPhases: new Set(),
        };
        let registered = false;
        try { registered = access.registerDisposer(lease, () => retire(owner)); }
        catch (_) { registered = false; }
        if (registered !== true || !isCurrent(owner)) {
          retire(owner);
          throw safeError();
        }
        owners.set(lease, owner);
      }
      if (!isCurrent(owner)) throw safeError();
      activeOwner = owner;

      const sequence = ++owner.generations[kind];
      return { owner, sequence };
    }

    function ownerForCurrentLease() {
      let access;
      let lease;
      try { access = getAccess(); lease = access && access.capture(); }
      catch (_) { throw safeError(); }
      if (!access || !lease) throw safeError();
      let owner = owners.get(lease);
      if (!owner) {
        const captured = captureOwner('bootstrap');
        owner = captured.owner;
        owner.bootstrap.generation = captured.sequence;
      }
      if (owner.access !== access || !isCurrent(owner)) throw safeError('private_scope_invalidated');
      if (activeOwner && activeOwner !== owner) retire(activeOwner);
      activeOwner = owner;
      return owner;
    }

    function captureBootstrapContext() {
      let owner;
      try { owner = ownerForCurrentLease(); } catch (_) { return null; }
      if (!owner.generations.bootstrap) {
        owner.generations.bootstrap = 1;
        owner.bootstrap.generation = 1;
      }
      const context = { owner, sequence: owner.bootstrap.generation };
      return bootstrapCurrent(context) ? context : null;
    }

    function latest(ctx, kind) {
      return isCurrent(ctx.owner) && ctx.owner.generations[kind] === ctx.sequence
        && (!ctx.bootstrapContext || bootstrapCurrent(ctx.bootstrapContext));
    }

    async function verify(ctx, kind) {
      if (!latest(ctx, kind)) return false;
      let verified = false;
      try { verified = await ctx.owner.access.verifyCurrent(ctx.owner.lease); }
      catch (_) { verified = false; }
      if (!verified || !latest(ctx, kind)) {
        if (!isCurrent(ctx.owner)) retire(ctx.owner);
        return false;
      }
      return true;
    }

    function entityKey(value) {
      return value === null || value === undefined ? null : String(value);
    }

    function captureEditorContext(action, entityId) {
      const kind = action === 'open' ? 'editorOpen' : action === 'save' ? 'editorSave' : null;
      if (!kind) return null;
      let owner;
      try { owner = ownerForCurrentLease(); } catch (_) { return null; }
      if (!owner || !isCurrent(owner)) return null;
      if (action === 'save' && (entityId === null || entityId === undefined)) entityId = state.currentPromptId;
      const key = entityKey(entityId);
      if (key === null) return null;
      if (action === 'open') owner.generations.editorOpen += 1;
      else if (!owner.generations.editorSave) owner.generations.editorSave = 1;
      const targets = Object.create(null);
      for (const id of EDITOR_TARGET_IDS) {
        try { targets[id] = doc.getElementById(id); }
        catch (_) { targets[id] = null; }
      }
      const context = {
        owner, kind, sequence: owner.generations[kind], entityId, entityKey: key,
        expectedPromptId: entityKey(state.currentPromptId), targets,
        viewToken: activeEditorView, installed: false,
      };
      if (action === 'save') owner.latestEditorSaveContext = context;
      return context;
    }

    function editorTargetsCurrent(context) {
      for (const [id, target] of Object.entries(context.targets || {})) {
        if (target && doc.getElementById(id) !== target) return false;
      }
      return true;
    }

    function editorContextCurrent(context) {
      if (!context || (context.kind !== 'editorOpen' && context.kind !== 'editorSave')
          || !latest(context, context.kind) || context.viewToken !== activeEditorView
          || !editorTargetsCurrent(context)) return false;
      const currentId = entityKey(state.currentPromptId);
      if (context.installed) return currentId === context.entityKey;
      if (context.kind === 'editorOpen') return currentId === context.expectedPromptId;
      return currentId === context.entityKey
        && (!activeEditorView || (activeEditorView.owner === context.owner
          && activeEditorView.entityId === context.entityKey));
    }

    async function verifyEditorContext(context) {
      if (!editorContextCurrent(context)) return false;
      return await verify(context, context.kind) && editorContextCurrent(context);
    }

    function captureActionContext(targetIds = []) {
      let owner;
      try { owner = ownerForCurrentLease(); }
      catch (_) { return null; }
      if (!owner || !isCurrent(owner)) return null;
      const targets = Object.create(null);
      for (const id of targetIds) {
        try { targets[id] = doc.getElementById(id); }
        catch (_) { targets[id] = null; }
      }
      return { owner, kind: 'actions', sequence: ++owner.generations.actions,
        viewToken: activeEditorView, targets };
    }

    function capturePaneActionContext(kind, targetIds = [], parentContext = null) {
      if (!PANE_ACTION_KINDS.has(kind) || !Array.isArray(targetIds)) return null;
      let owner;
      if (parentContext) {
        const allowedParents = PANE_ACTION_PARENTS[kind];
        if (!allowedParents?.has(parentContext.kind) || parentContext.paneAction !== true
            || !actionContextCurrent(parentContext)) return null;
        owner = parentContext.owner;
      } else {
        try { owner = ownerForCurrentLease(); }
        catch (_) { return null; }
      }
      if (!owner || !isCurrent(owner)) return null;
      const targets = Object.create(null);
      for (const id of targetIds) {
        if (typeof id !== 'string' || !id) return null;
        let target;
        try {
          target = parentContext ? parentContext.targets?.[id] : doc.getElementById(id);
          if (!target || doc.getElementById(id) !== target) return null;
        } catch (_) { return null; }
        targets[id] = target;
      }
      const currentView = parentContext ? parentContext.currentView : state.currentView;
      if (parentContext && currentView !== state.currentView) return null;
      const sequence = owner.generations[kind];
      if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Number.MAX_SAFE_INTEGER) return null;
      owner.generations[kind] = sequence + 1;
      return {
        owner, kind, sequence: sequence + 1, paneAction: true,
        viewToken: parentContext ? parentContext.viewToken : activeEditorView,
        currentView, targets, parentContext,
      };
    }

    function actionContextCurrent(context) {
      const paneAction = context?.paneAction === true;
      const generationKind = paneAction ? context.kind : 'actions';
      if (!context || (paneAction && !PANE_ACTION_KINDS.has(context.kind))
          || !latest(context, generationKind) || context.viewToken !== activeEditorView) return false;
      if (paneAction && context.currentView !== state.currentView) return false;
      if (paneAction && context.parentContext && !actionContextCurrent(context.parentContext)) return false;
      for (const [id, target] of Object.entries(context.targets || {})) {
        try { if (doc.getElementById(id) !== target) return false; }
        catch (_) { return false; }
      }
      return true;
    }

    function claimPanePublication(context, id) {
      const owner = context?.owner;
      const node = context?.targets?.[id];
      if (!context?.paneAction || !owner?.publishedPaneNodes || !node) return false;
      if (!actionContextCurrent(context) || doc.getElementById(id) !== node || !actionContextCurrent(context)) return false;
      try { panePublicationOwners.set(node, owner); owner.publishedPaneNodes.set(node, id); }
      catch (_) { return false; }
      return true;
    }

    async function verifyActionContext(context) {
      if (!actionContextCurrent(context)) return false;
      const generationKind = context.paneAction === true ? context.kind : 'actions';
      return await verify(context, generationKind) && actionContextCurrent(context);
    }

    async function requestAction(context, requestUrl, requestOptions = {}, isActionCurrent = null) {
      const generationKind = context?.paneAction === true ? context.kind : 'actions';
      const paneRead = context?.paneAction === true
        && (context.kind === 'conversationsLoad' || context.kind === 'backupsLoad');
      const current = () => actionContextCurrent(context)
        && (typeof isActionCurrent !== 'function' || isActionCurrent());
      if (!(await verifyActionContext(context)) || !current()) return null;
      const controller = makeController(context.owner);
      try {
        const requestOptionsForContext = paneRead ? requestOptions : { ...requestOptions, retries: 0 };
        const data = await fetchJson(context, generationKind, requestUrl, controller,
          requestOptionsForContext, current);
        if (!(await verifyActionContext(context)) || !current()) return null;
        return { ok: true, data };
      } catch (error) {
        if (error && error.code === 'private_scope_invalidated') return null;
        if (!(await verifyActionContext(context)) || !current()) return null;
        throw error;
      } finally {
        if (controller) context.owner.controllers.delete(controller);
      }
    }

    function waitAction(context, milliseconds, isActionCurrent = null) {
      const current = () => actionContextCurrent(context)
        && (typeof isActionCurrent !== 'function' || isActionCurrent());
      if (!context || !current()) return Promise.resolve(false);
      const controller = makeController(context.owner);
      return ownedDelay(context.owner, controller, milliseconds).then(async () => {
        if (!current() || !(await verifyActionContext(context))) return false;
        return current();
      }).catch(error => {
        if (error && error.code === 'private_scope_invalidated') return false;
        throw error;
      }).finally(() => {
        if (controller) context.owner.controllers.delete(controller);
      });
    }

    async function publishConversations(context, data, formatters = {}) {
      if (!(await verifyActionContext(context))) return false;
      const list = context.targets['pe-conv-list'];
      if (doc.getElementById('pe-conv-list') !== list) return false;
      const escape = formatters.escape;
      const timeAgo = formatters.timeAgo;
      // Without `scope=fleet` the route answers a bare array; with it, the
      // `{ conversations, machines, partial }` envelope. One code path accepts both.
      const convs = Array.isArray(data) ? data : (Array.isArray(data?.conversations) ? data.conversations : []);
      const statusHtml = fleetStatusBlocks(data && data.machines, escape);
      const clickArg = (value) => escape(String(value || '')).replace(/'/g, '&#39;');
      if (!convs.length) {
        const emptyHtml = statusHtml + '<div class="pe-empty-state"><h3>No Conversations Imported</h3><p>Click "Import All Sessions" to copy session conversations into the database.</p></div>';
        if (!(await verifyActionContext(context)) || doc.getElementById('pe-conv-list') !== list
            || !claimPanePublication(context, 'pe-conv-list')) return false;
        list.innerHTML = emptyHtml;
        return true;
      }
      const html = statusHtml + convs.map(c => {
        // A fleet-stamped row shows its ◈ machine chip and its view is read on that box.
        const chip = typeof machineChipHtml === 'function' ? machineChipHtml(c) : '';
        return `<div class="prompt-item" style="border-left-color:var(--green)" onclick="PE.viewConversation('${clickArg(c.session_id)}', '${clickArg(c.machine)}')">
    <div class="prompt-title">${escape(c.title || c.first_message?.slice(0, 60) || c.session_id.slice(0, 8))}</div>
    <div class="prompt-meta">${chip}
      <span style="color:var(--accent)">${escape((globalThis.CtmFsPath?.shortenHome(String(c.project_path || ''), globalThis.CtmFsPath?.flavorForPath(String(c.project_path || ''))) ?? String(c.project_path || '')) || '')}</span>
      <span>${c.user_msg_count} user / ${c.assistant_msg_count} assistant msgs</span>
      <span>${c.git_branch || ''}</span><span>${timeAgo(c.imported_at)}</span>
    </div>
  </div>`;
      }).join('');
      if (!(await verifyActionContext(context)) || doc.getElementById('pe-conv-list') !== list
          || !claimPanePublication(context, 'pe-conv-list')) return false;
      list.innerHTML = html;
      return true;
    }

    async function requestPaneRead(context, requestUrl, options = {}) {
      const { targetId, title, renderError, onRetry, isCallerCurrent } = options;
      const target = context?.targets?.[targetId];
      if (!target || typeof renderError !== 'function') return null;
      try {
        return await requestAction(context, requestUrl);
      } catch (error) {
        if (error && error.code === 'private_scope_invalidated') return null;
        const callerCurrent = () => typeof isCallerCurrent !== 'function' || isCallerCurrent();
        if (!(await verifyActionContext(context)) || doc.getElementById(targetId) !== target
            || !callerCurrent()) return null;
        renderError(target, { title, error, onRetry });
        if (!(await verifyActionContext(context)) || doc.getElementById(targetId) !== target
            || !callerCurrent()) return null;
        return null;
      }
    }

    function clearEditorTimerRecord(owner, record) {
      if (!owner || !record || owner.editorTimers.get(record.slot) !== record) return false;
      owner.editorTimers.delete(record.slot);
      try { if (record.handle !== null) win.clearTimeout(record.handle); }
      catch (_) { noteCleanupFailure(owner, 'timer_clear_failed'); }
      if (state[record.slot] === record.handle) state[record.slot] = null;
      record.context = null;
      record.callback = null;
      return true;
    }

    function clearEditorTimers(owner) {
      if (!owner || !owner.editorTimers) return;
      for (const record of [...owner.editorTimers.values()]) clearEditorTimerRecord(owner, record);
    }

    function clearEditorTimersForView(view) {
      if (!view || !view.owner) return;
      for (const record of [...view.owner.editorTimers.values()]) {
        if (record.context && record.context.viewToken === view) clearEditorTimerRecord(view.owner, record);
      }
    }

    function clearOwnedEditorView(view) {
      if (!view || activeEditorView !== view) return false;
      const owner = view.owner;
      clearEditorTimersForView(view);
      let remainsInstalled = false;
      try {
        remainsInstalled = entityKey(state.currentPromptId) === view.entityId
          && view.targets && view.targets['pe-editor']
          && doc.getElementById('pe-editor') === view.targets['pe-editor'];
      } catch (_) { owner.editorViewClearFailures = Math.min(9999, (owner.editorViewClearFailures || 0) + 1); }
      if (remainsInstalled) {
        for (const [name, value] of [
          ['currentPromptId', null], ['tags', []], ['starred', false],
          ['saveRevision', 0], ['savedRevision', 0], ['saveInFlight', false], ['saveOperation', null],
        ]) {
          try { state[name] = value; }
          catch (_) { owner.editorViewClearFailures = Math.min(9999, (owner.editorViewClearFailures || 0) + 1); }
        }
        for (const [id, property, value] of [
          ['pe-editor', 'innerHTML', ''], ['pe-md-input', 'value', ''],
          ['pe-prompt-title-input', 'value', ''], ['pe-prompt-context-type', 'value', ''],
          ['pe-lifecycle-select', 'value', ''], ['pe-star-btn', 'innerHTML', ''],
          ['pe-status-saved', 'textContent', ''],
        ]) {
          const target = view.targets[id];
          try { if (target && doc.getElementById(id) === target) target[property] = value; }
          catch (_) { owner.editorViewClearFailures = Math.min(9999, (owner.editorViewClearFailures || 0) + 1); }
        }
        const tagsContainer = view.targets['pe-tags-input'];
        const tagInput = view.targets['pe-tag-input'];
        let ownsOriginalTagInput = false;
        try {
          ownsOriginalTagInput = Boolean(tagsContainer && tagInput
            && doc.getElementById('pe-tags-input') === tagsContainer
            && doc.getElementById('pe-tag-input') === tagInput
            && typeof tagsContainer.contains === 'function'
            && tagsContainer.contains(tagInput));
        } catch (_) { owner.editorViewClearFailures = Math.min(9999, (owner.editorViewClearFailures || 0) + 1); }
        if (ownsOriginalTagInput) {
          try { tagInput.value = ''; }
          catch (_) { owner.editorViewClearFailures = Math.min(9999, (owner.editorViewClearFailures || 0) + 1); }
          try { tagsContainer.replaceChildren(tagInput); }
          catch (_) { owner.editorViewClearFailures = Math.min(9999, (owner.editorViewClearFailures || 0) + 1); }
        }
        for (const [id, display] of [
          ['pe-meta-bar', 'none'], ['pe-editor-toolbar', 'none'],
          ['pe-editor-wrapper', 'none'], ['pe-editor-empty', ''],
        ]) {
          const target = view.targets[id];
          try { if (target && doc.getElementById(id) === target && target.style) target.style.display = display; }
          catch (_) { owner.editorViewClearFailures = Math.min(9999, (owner.editorViewClearFailures || 0) + 1); }
        }
      }
      activeEditorView = null;
      if (owner.editorView === view) owner.editorView = null;
      return true;
    }

    function installEditorView(context) {
      if (!context || context.kind !== 'editorOpen' || !editorContextCurrent(context)) return null;
      const owner = context.owner;
      const previous = activeEditorView;
      clearEditorTimers(owner);
      if (previous) {
        if (state.saveOperation && state.saveOperation.context
            && state.saveOperation.context.viewToken === previous) {
          state.saveOperation = null;
          state.saveInFlight = false;
        }
      }
      if (!editorContextCurrent(context)) return null;
      owner.generations.editorSave += 1;
      owner.latestEditorSaveContext = null;
      const view = { owner, entityId: context.entityKey, targets: context.targets,
        saveGeneration: owner.generations.editorSave };
      const currentSave = owner.currentSaveOperation;
      if (currentSave && currentSave.context && currentSave.context.viewToken !== view) {
        owner.currentSaveOperation = null;
        if (state.saveOperation === currentSave) {
          state.saveOperation = null;
          state.saveInFlight = false;
        }
      }
      activeEditorView = view;
      owner.editorView = view;
      context.viewToken = view;
      context.installed = true;
      return view;
    }

    function beginEditorSave(context, revision, payload) {
      if (!editorContextCurrent(context)) return null;
      const owner = context.owner;
      for (const operation of owner.saveOperations) {
        if (!operation.finished && operation.entityId === context.entityKey) return null;
      }
      const operation = { owner, context, entityId: context.entityKey, revision, payload, finished: false };
      owner.saveOperations.add(operation);
      owner.currentSaveOperation = operation;
      state.saveOperation = operation;
      state.saveInFlight = true;
      return operation;
    }

    function finishEditorSave(operation) {
      if (!operation || operation.finished) return false;
      operation.finished = true;
      const owner = operation.owner;
      if (owner && owner.saveOperations) owner.saveOperations.delete(operation);
      if (owner && owner.currentSaveOperation === operation) owner.currentSaveOperation = null;
      operation.payload = null;
      operation.context = null;
      if (state.saveOperation !== operation) return false;
      state.saveOperation = null;
      state.saveInFlight = false;
      return true;
    }

    function editorSaveInFlight(context) {
      if (!context || !context.owner || !context.owner.saveOperations) return false;
      for (const operation of context.owner.saveOperations) {
        if (!operation.finished && operation.entityId === context.entityKey) return true;
      }
      return false;
    }

    function editorSaveFollowupContext(context) {
      if (!context || !context.owner) return null;
      const latestContext = context.owner.latestEditorSaveContext;
      return latestContext && latestContext.entityKey === context.entityKey
        && editorContextCurrent(latestContext) ? latestContext : null;
    }

    async function requestEditor(context, requestUrl, requestOptions = {}) {
      if (!(await verifyEditorContext(context)) || !editorContextCurrent(context)) return null;
      const controller = makeController(context.owner);
      try {
        const data = await fetchJson(context, context.kind, requestUrl, controller, requestOptions);
        if (!(await verifyEditorContext(context)) || !editorContextCurrent(context)) {
          if (data && typeof data === 'object' && data.content) data.content = null;
          return null;
        }
        return data;
      } finally {
        if (controller) context.owner.controllers.delete(controller);
      }
    }

    function clearEditorTimer(context, slot) {
      if (!context || !EDITOR_TIMER_SLOTS.has(slot)) return false;
      const record = context.owner.editorTimers.get(slot);
      if (!record || !record.context || record.context.entityKey !== context.entityKey
          || record.context.viewToken !== context.viewToken) return false;
      return clearEditorTimerRecord(context.owner, record);
    }

    function scheduleEditorTimer(context, slot, delayMs, callback) {
      if (!EDITOR_TIMER_SLOTS.has(slot) || typeof callback !== 'function'
          || !editorContextCurrent(context)) return null;
      const owner = context.owner;
      const previous = owner.editorTimers.get(slot);
      if (previous) clearEditorTimerRecord(owner, previous);
      const record = { owner, slot, handle: null, context, callback };
      try {
        record.handle = win.setTimeout(() => {
          if (owner.editorTimers.get(slot) !== record) return;
          owner.editorTimers.delete(slot);
          if (state[slot] === record.handle) state[slot] = null;
          const callbackContext = record.context;
          const run = record.callback;
          record.context = null;
          record.callback = null;
          if (!callbackContext || typeof run !== 'function') return;
          Promise.resolve(verifyEditorContext(callbackContext)).then(current => {
            if (current && editorContextCurrent(callbackContext)) return run(callbackContext);
            return undefined;
          }).catch(() => {
            owner.editorTimerFailures = Math.min(9999, (owner.editorTimerFailures || 0) + 1);
          });
        }, delayMs);
      } catch (_) {
        owner.editorTimerLaunchFailures = Math.min(9999, owner.editorTimerLaunchFailures + 1);
        return null;
      }
      owner.editorTimers.set(slot, record);
      state[slot] = record.handle;
      return record.handle;
    }

    function callEditorAction(context, name, ...args) {
      if (!editorContextCurrent(context)) return { current: false, value: undefined };
      const callback = editorActions[name];
      const value = typeof callback === 'function' ? callback(...args) : undefined;
      if (value && typeof value.then === 'function') {
        value.catch(() => {
          context.owner.editorCallbackFailures = Math.min(9999, (context.owner.editorCallbackFailures || 0) + 1);
        });
      }
      return { current: editorContextCurrent(context), value };
    }

    async function openEditorPrompt(id, openSequence, getOpenSequence) {
      const context = captureEditorContext('open', id);
      if (!context) return false;
      const current = () => editorContextCurrent(context)
        && (typeof getOpenSequence !== 'function' || getOpenSequence() === openSequence);
      if (!(await verifyEditorContext(context)) || !current()) return false;
      let preserve = false;
      const preserved = callEditorAction(context, 'shouldPreserveActivePromptEditor', id);
      if (!preserved.current || !(await verifyEditorContext(context)) || !current()) return false;
      preserve = preserved.value === true;
      if (preserve) return true;

      if (context.expectedPromptId && context.expectedPromptId !== context.entityKey) {
        const flushed = callEditorAction(context, 'flushMarkdown');
        if (!flushed.current || !(await verifyEditorContext(context)) || !current()) return false;
      }

      let prompt;
      try { prompt = await requestEditor(context, api(`/prompts/${context.entityId}`)); }
      catch (error) {
        if (!(await verifyEditorContext(context)) || !current()) return false;
        callEditorAction(context, 'showPromptActionError', 'Could not open prompt', error);
        return false;
      }
      if (!prompt || !(await verifyEditorContext(context)) || !current()) return false;
      if (!installEditorView(context)) return false;

      state.currentPromptId = id;
      if (!current()) return false;
      state.saveRevision = 0;
      state.savedRevision = 0;
      state.saveInFlight = false;
      state.saveOperation = null;
      let tags;
      try {
        const parsed = JSON.parse(prompt.tags || '[]');
        tags = Array.isArray(parsed) ? parsed : String(parsed).split(',').filter(Boolean);
      } catch (_) { tags = (prompt.tags || '').split(',').filter(Boolean); }
      state.tags = tags;
      state.starred = !!prompt.starred;
      if (!current()) return false;

      const targets = context.targets;
      const htmlInput = prompt.content_html || prompt.content || '';
      let html = htmlInput;
      if (html.includes('docs-internal-guid') || html.includes('margin-top:0pt') || /<p[^>]*dir="ltr"/.test(html)) {
        const cleaned = callEditorAction(context, 'cleanPastedHtml', html);
        if (!cleaned.current) return false;
        html = cleaned.value;
      }
      const sanitized = callEditorAction(context, 'sanitizeEditorHtml', html);
      if (!sanitized.current) return false;
      html = sanitized.value;
      if (!current()) return false;

      targets['pe-meta-bar'].style.display = 'flex';
      targets['pe-editor-toolbar'].style.display = 'flex';
      targets['pe-editor-wrapper'].style.display = 'block';
      targets['pe-editor-empty'].style.display = 'none';
      if (!current()) return false;
      let shownView = callEditorAction(context, 'showView', 'editor');
      if (!shownView.current) return false;

      targets['pe-prompt-title-input'].value = prompt.title || '';
      targets['pe-prompt-context-type'].value = prompt.context_type || 'general';
      if (targets['pe-lifecycle-select']) targets['pe-lifecycle-select'].value = prompt.lifecycle_status || 'draft';
      targets['pe-editor'].innerHTML = html;
      targets['pe-star-btn'].innerHTML = state.starred ? '&#9733;' : '&#9734;';
      targets['pe-star-btn'].style.color = state.starred ? 'var(--yellow)' : '';
      if (!current()) return false;

      const childrenPanel = doc.getElementById('pe-children-panel');
      if (childrenPanel) childrenPanel.remove();
      const childCount = prompt.child_count || (state.prompts.find(item => item.id === id) || {}).child_count || 0;
      if (!current()) return false;
      if (childCount > 0) {
        const renderedChildren = callEditorAction(context, 'renderChildrenPanel', id);
        if (!renderedChildren.current) return false;
      }

      const markdownInput = targets['pe-md-input'];
      if (markdownInput) {
        const converted = callEditorAction(context, 'htmlToMarkdown', html);
        if (!converted.current) return false;
        markdownInput.value = converted.value;
      }
      for (const name of ['applyEditorMode', 'richVarChipsDecorate', 'renderTags',
        'updateWordCount', 'updateStatusBar', 'updateUsageBadge']) {
        const result = callEditorAction(context, name);
        if (!result.current) return false;
      }
      const renderedList = callEditorAction(context, 'renderPromptList');
      if (!renderedList.current) return false;
      const search = targets['pe-prompt-search'];
      const query = (search && search.value || '').trim().toLowerCase();
      if (query) {
        if (!callEditorAction(context, 'filterVisibleItems', query).current) return false;
        if (!callEditorAction(context, 'deepSearchDebounced', query).current) return false;
      }

      const imagePathMap = Object.create(null);
      if (Array.isArray(prompt.images)) {
        for (const image of prompt.images) imagePathMap[image.id] = image.file_path;
      }
      const images = typeof targets['pe-editor'].querySelectorAll === 'function'
        ? targets['pe-editor'].querySelectorAll('img') : [];
      for (const image of images) {
        if (!current()) return false;
        if (image.dataset.imageId) {
          const filePath = imagePathMap[image.dataset.imageId];
          if (filePath) image.dataset.filePath = filePath;
          const setup = callEditorAction(context, 'setupImageHandlers', image);
          if (!setup.current) return false;
        }
      }
      const navigatingCursor = typeof editorActions.cursorNavigationActive === 'function'
        && editorActions.cursorNavigationActive();
      if (!navigatingCursor) {
        if (!callEditorAction(context, 'recordCursorPosition').current) return false;
      }
      if (typeof state.onHashUpdate === 'function') {
        const updateHash = callEditorAction(context, 'updateHash');
        if (!updateHash.current) return false;
      }
      if (!callEditorAction(context, 'refreshSidekick').current) return false;
      const queueSelect = targets['qp-prompt-select'];
      if (queueSelect && queueSelect.querySelector(`option[value="${id}"]`)) queueSelect.value = id;
      return current();
    }

    async function saveEditorPrompt(inheritedContext = null) {
      const context = inheritedContext || captureEditorContext('save');
      if (!context || !(await verifyEditorContext(context)) || !editorContextCurrent(context)) return false;
      if (editorSaveInFlight(context)) return false;
      clearEditorTimer(context, 'saveTimeout');
      const targets = context.targets;
      const revision = state.saveRevision;
      const mode = state.editorMode;
      let content;
      if (mode === 'markdown') {
        const markdownInput = targets['pe-md-input'];
        const markdown = markdownInput ? markdownInput.value || '' : '';
        if (!editorContextCurrent(context)) return false;
        callEditorAction(context, 'flushMarkdown');
        if (!editorContextCurrent(context)) return false;
        const renderedMarkdown = callEditorAction(context, 'getMarkdownRenderedText');
        if (!renderedMarkdown.current) return false;
        if (renderedMarkdown.value !== markdown) {
          const snapshot = callEditorAction(context, 'renderMarkdownSnapshot', markdown);
          if (!snapshot.current) return false;
        }
        content = markdown;
      } else {
        const editor = targets['pe-editor'];
        content = editor ? editor.innerText : '';
        if (!editorContextCurrent(context)) return false;
      }
      const title = targets['pe-prompt-title-input'].value;
      const contextType = targets['pe-prompt-context-type'].value;
      const tags = Array.isArray(state.tags) ? state.tags.slice() : state.tags;
      const starred = !!state.starred;
      if (!editorContextCurrent(context)) return false;
      const richHtml = callEditorAction(context, 'readRichEditorHtml');
      if (!richHtml.current) return false;
      const contentHtml = richHtml.value;
      const data = { title, content, content_html: contentHtml, context_type: contextType, tags, starred };
      const onPromptSaved = state.onPromptSaved;
      const payload = JSON.stringify(data);
      if (!(await verifyEditorContext(context)) || !editorContextCurrent(context)) return false;
      const operation = beginEditorSave(context, revision, payload);
      if (!operation) return false;
      try {
        await requestEditor(context, api(`/prompts/${context.entityId}`), {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: payload,
        });
        if (!(await verifyEditorContext(context)) || !editorContextCurrent(context)) return false;
        state.savedRevision = Math.max(state.savedRevision, revision);
        clearEditorTimer(context, 'saveRetryTimer');
        if (revision === state.saveRevision && targets['pe-status-saved']) {
          targets['pe-status-saved'].textContent = `Saved ${editorActions.savedTime()}`;
        }
        if (!editorContextCurrent(context)) return false;
        if (typeof onPromptSaved === 'function') {
          onPromptSaved(context.entityId, data.title, data.content);
          if (!editorContextCurrent(context)) return false;
        }
        return true;
      } catch (error) {
        if (!(await verifyEditorContext(context)) || !editorContextCurrent(context)) return false;
        if (targets['pe-status-saved']) targets['pe-status-saved'].textContent = 'Save failed — will retry';
        if (!editorContextCurrent(context)) return false;
        scheduleEditorTimer(context, 'saveRetryTimer', 3000, () => saveEditorPrompt(context));
        return false;
      } finally {
        finishEditorSave(operation);
        const followupContext = editorContextCurrent(context) ? context : editorSaveFollowupContext(context);
        if (followupContext && state.savedRevision < state.saveRevision
            && !state.saveTimeout && !state.saveRetryTimer) {
          scheduleEditorTimer(followupContext, 'saveTimeout', 100, () => saveEditorPrompt(followupContext));
        }
      }
    }

    function scheduleEditorAutosave() {
      const context = captureEditorContext('save');
      if (!context || !editorContextCurrent(context)) return false;
      state.saveRevision += 1;
      clearEditorTimer(context, 'saveTimeout');
      const handle = scheduleEditorTimer(context, 'saveTimeout', 1500, () => saveEditorPrompt(context));
      if (!handle || !editorContextCurrent(context)) return false;
      const status = context.targets['pe-status-saved'];
      if (status) status.textContent = 'Unsaved...';
      return true;
    }

    function scheduleBootstrapRetry(context, handlers) {
      if (!bootstrapCurrent(context)) return false;
      const owner = context.owner;
      const bootstrap = owner.bootstrap;
      if (bootstrap.retryTimer || typeof handlers.isActive !== 'function'
          || typeof handlers.onRetry !== 'function') return false;
      let active = false;
      try { active = handlers.isActive() === true; } catch (_) { active = false; }
      if (!active || !bootstrapCurrent(context)) return false;
      const delayMs = Math.min(10000, 1500 * Math.pow(2, Math.min(bootstrap.retryCount, 3)));
      bootstrap.retryCount += 1;
      const record = { handle: null, sequence: context.sequence };
      try {
        record.handle = win.setTimeout(() => {
          if (bootstrap.retryTimer !== record) return;
          bootstrap.retryTimer = null;
          if (!bootstrapCurrent(context)) return;
          let panelActive = false;
          try { panelActive = handlers.isActive() === true; } catch (_) { panelActive = false; }
          if (panelActive && bootstrapCurrent(context)) {
            try { handlers.onRetry(context); }
            catch (_) { bootstrap.retryLaunchFailures = Math.min(9999, bootstrap.retryLaunchFailures + 1); }
          }
        }, delayMs);
      } catch (_) {
        return false;
      }
      bootstrap.retryTimer = record;
      return true;
    }

    function ensureBootstrap(run, handlers = {}, inheritedContext = null) {
      let owner;
      try { owner = inheritedContext ? inheritedContext.owner : ownerForCurrentLease(); }
      catch (_) { return Promise.resolve(false); }
      if (!owner || !isCurrent(owner)) return Promise.resolve(false);
      const bootstrap = owner.bootstrap;
      if (inheritedContext && !bootstrapCurrent(inheritedContext)) return Promise.resolve(false);
      const existingContext = { owner, sequence: bootstrap.generation };
      if (bootstrap.done && bootstrapCurrent(existingContext)) return Promise.resolve(true);
      if (bootstrap.promise && bootstrap.promiseGeneration === bootstrap.generation
          && bootstrapCurrent(existingContext)) return bootstrap.promise;

      let sequence;
      if (inheritedContext) sequence = inheritedContext.sequence;
      else {
        clearBootstrapRetry(owner);
        sequence = ++owner.generations.bootstrap;
        bootstrap.generation = sequence;
      }
      const context = { owner, sequence };
      if (!bootstrapCurrent(context) || typeof run !== 'function') return Promise.resolve(false);

      let settle;
      const promise = new Promise(resolve => { settle = resolve; });
      bootstrap.done = false;
      bootstrap.promise = promise;
      bootstrap.promiseGeneration = sequence;
      const finish = async () => {
        let result = false;
        try {
          if (await verify(context, 'bootstrap') && bootstrapCurrent(context)) {
            const runResult = await run(context);
            if (runResult !== false && await verify(context, 'bootstrap') && bootstrapCurrent(context)) {
              bootstrap.done = true;
              bootstrap.retryCount = 0;
              clearBootstrapRetry(owner);
              result = true;
            }
          }
        } catch (error) {
          if (await verify(context, 'bootstrap') && bootstrapCurrent(context)
              && !(error && error.code === 'private_scope_invalidated')) {
            try { await handlers.onError?.(error, context); }
            catch (_) { bootstrap.errorHandlerFailures = Math.min(9999, bootstrap.errorHandlerFailures + 1); }
          }
        } finally {
          if (bootstrap.promise === promise) {
            bootstrap.promise = null;
            bootstrap.promiseGeneration = 0;
          }
          settle(result);
        }
      };
      finish();
      return promise;
    }

    function invalidateBootstrap(resetBackoff = true, inheritedContext = null) {
      let owner;
      try { owner = inheritedContext ? inheritedContext.owner : ownerForCurrentLease(); }
      catch (_) { return null; }
      if (!owner || !isCurrent(owner) || (inheritedContext && !bootstrapCurrent(inheritedContext))) return null;
      clearBootstrapRetry(owner);
      owner.bootstrap.done = false;
      owner.bootstrap.generation = ++owner.generations.bootstrap;
      if (resetBackoff) owner.bootstrap.retryCount = 0;
      return { owner, sequence: owner.bootstrap.generation };
    }

    function bootstrapLoaded() {
      let owner;
      try { owner = ownerForCurrentLease(); } catch (_) { return false; }
      return owner.bootstrap.done && bootstrapCurrent({ owner, sequence: owner.bootstrap.generation });
    }

    function loadedBootstrapContext() {
      let owner;
      try { owner = ownerForCurrentLease(); } catch (_) { return null; }
      const context = { owner, sequence: owner.bootstrap.generation };
      return owner.bootstrap.done && bootstrapCurrent(context) ? context : null;
    }

    function bootstrapSnapshot() {
      let owner;
      try { owner = ownerForCurrentLease(); }
      catch (_) { return Object.freeze({ done: false, promise: null, retryTimer: null, generation: 0 }); }
      const bootstrap = owner.bootstrap;
      const context = { owner, sequence: bootstrap.generation };
      return Object.freeze({
        done: bootstrap.done && bootstrapCurrent(context),
        inFlight: !!(bootstrap.promise && bootstrap.promiseGeneration === bootstrap.generation),
        promise: bootstrap.promise,
        retryTimer: bootstrap.retryTimer,
        generation: bootstrap.generation,
      });
    }

    function makeController(owner) {
      const Controller = win.AbortController;
      if (typeof Controller !== 'function') return null;
      const controller = new Controller();
      owner.controllers.add(controller);
      return controller;
    }

    function ownedDelay(owner, controller, milliseconds) {
      if (!isCurrent(owner) || (controller && controller.signal.aborted)) return Promise.reject(safeError('private_scope_invalidated'));
      return new Promise((resolve, reject) => {
        const record = { timer: null, controller, onAbort: null, reject: error => reject(error) };
        const finish = () => {
          if (!owner.delays.delete(record)) return;
          if (record.timer !== null) {
            try { win.clearTimeout(record.timer); }
            catch (_) { noteCleanupFailure(owner, 'timer_clear_failed'); }
          }
          if (controller) {
            try { controller.signal.removeEventListener('abort', onAbort); }
            catch (_) { noteCleanupFailure(owner, 'abort_listener_remove_failed'); }
          }
          if (isCurrent(owner)) resolve();
          else reject(safeError('private_scope_invalidated'));
        };
        const onAbort = () => clearDelay(owner, record);
        record.onAbort = onAbort;
        record.timer = win.setTimeout(finish, milliseconds);
        owner.delays.add(record);
        if (controller) {
          controller.signal.addEventListener('abort', onAbort, { once: true });
          if (controller.signal.aborted) onAbort();
        }
      });
    }

    async function fetchJson(ctx, kind, requestUrl, controller, requestOptions = {}, isRequestCurrent = null) {
      const requestCurrent = () => typeof isRequestCurrent !== 'function' || isRequestCurrent();
      const net = reliability.create({
        fetchFn: async (url, init = {}) => {
          if (!(await verify(ctx, kind)) || !latest(ctx, kind) || !requestCurrent()) throw safeError('private_scope_invalidated');
          const signal = controller && controller.signal;
          if (signal && signal.aborted) throw safeError('private_scope_invalidated');
          const response = await fetchFn(url, { ...init, ...(signal ? { signal } : {}) });
          if (!(await verify(ctx, kind)) || !latest(ctx, kind) || !requestCurrent()) {
            cancelBody(response, ctx.owner, noteCleanupFailure);
            throw safeError('private_scope_invalidated');
          }
          ctx.owner.responses.add(response);
          return {
            ok: response.ok,
            status: response.status,
            headers: response.headers,
            text: async () => {
              if (!(await verify(ctx, kind)) || !latest(ctx, kind) || !requestCurrent()) {
                cancelBody(response, ctx.owner, noteCleanupFailure);
                ctx.owner.responses.delete(response);
                throw safeError('private_scope_invalidated');
              }
              try {
                const text = await response.text();
                if (!(await verify(ctx, kind)) || !latest(ctx, kind) || !requestCurrent()) throw safeError('private_scope_invalidated');
                return text;
              } finally {
                ctx.owner.responses.delete(response);
              }
            },
          };
        },
        sleep: milliseconds => ownedDelay(ctx.owner, controller, milliseconds),
      });
      const retryable = (status, error) => latest(ctx, kind)
        && !(controller && controller.signal.aborted)
        && (status === 0 || status === 503)
        && !(error && error.code === 'private_scope_invalidated');
      return net.reliableJsonFetch(requestUrl, {
        ...requestOptions,
        signal: controller && controller.signal,
        retryOn: retryable,
      });
    }

    return Object.freeze({
      loadFolders: contentLoaders.loadFolders, loadPrompts: contentLoaders.loadPrompts,
      fetchBootstrapJson: contentLoaders.fetchBootstrapJson, contextCurrent: contentLoaders.contextCurrent,
      loadPromptEditorSettings: contentLoaders.loadPromptEditorSettings, loadHarvestStats: contentLoaders.loadHarvestStats,
      loadPatternSuggestions: contentLoaders.loadPatternSuggestions, loadDomainStatsAndMaybeAutoTag: contentLoaders.loadDomainStatsAndMaybeAutoTag,
      captureBootstrapContext, ensureBootstrap, verifyBootstrap: context => verify(context, 'bootstrap'),
      bootstrapCurrent, invalidateBootstrap, bootstrapLoaded, loadedBootstrapContext,
      scheduleBootstrapRetry, bootstrapSnapshot,
      captureEditorContext, editorContextCurrent, verifyEditorContext, requestEditor,
      captureActionContext, actionContextCurrent, verifyActionContext, requestAction,
      capturePaneActionContext, waitAction, publishConversations, publishBackups: backupView.publishBackups, requestPaneRead, claimPaneStatus: context => claimPanePublication(context, 'pe-backup-status'),
      installEditorView, beginEditorSave, finishEditorSave, editorSaveInFlight,
      editorSaveFollowupContext, scheduleEditorTimer, clearEditorTimer,
      openEditorPrompt, saveEditorPrompt, scheduleEditorAutosave,
    });
  }

  return Object.freeze({ create });
});

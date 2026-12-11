'use strict';

(function exposePePrivatePreferences(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PEPrivatePreferences = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  const KEYS = new Set([
    'pe_editor_mode', 'pe_md_sub', 'pe_collapsed_lifecycle',
    'pe_domain_nav_expanded', 'pe_expanded_groups', 'ctmPromptNewSessionProvider',
  ]);

  function createPePrivatePreferences(options = {}) {
    const state = options.state;
    const getAccess = options.getAccess;
    const doc = options.document;
    const reportError = options.onPreferenceError;
    let owner = null;
    let generation = 0;

    if (!state || typeof getAccess !== 'function') throw new TypeError('Prompt Editor preference state and access getter are required');

    function reset() {
      state.editorMode = 'rich';
      state.mdSub = 'split';
      state.newSessionProvider = 'claude';
      state.collapsedLifecycle = new Set();
      state.domainNavExpanded = false;
      state.expandedGroups = new Set();
    }

    function report(error, operation) {
      if (typeof reportError === 'function') reportError(error, operation);
    }

    function current(candidate) {
      try {
        const installed = getAccess();
        return !!candidate && !candidate.retired && candidate.access === installed
          && installed.capture() === candidate.lease && installed.isCurrent(candidate.lease);
      } catch { return false; }
    }

    function retire(candidate) {
      if (!candidate) return;
      candidate.retired = true;
      if (owner !== candidate) return;
      owner = null;
      reset();
    }

    function read(candidate, name) {
      if (!KEYS.has(name) || !current(candidate)) return null;
      try { return candidate.store.getItem(name); }
      catch (error) { if (current(candidate)) report(error, 'read'); return null; }
    }

    function write(candidate, name, value) {
      if (!KEYS.has(name) || !current(candidate)) return false;
      try { candidate.store.setItem(name, value); return current(candidate); }
      catch (error) { if (current(candidate)) report(error, 'write'); return false; }
    }

    function setFromJson(candidate, name) {
      try { return new Set(JSON.parse(read(candidate, name) || '[]')); }
      catch { return new Set(); }
    }

    function ensure() {
      let access;
      let lease;
      try { access = getAccess(); lease = access && access.capture(); }
      catch (error) { if (owner) retire(owner); report(error, 'capture'); return null; }
      let valid = false;
      try { valid = !!access && !!lease && access.isCurrent(lease); }
      catch (error) { if (owner) retire(owner); report(error, 'validate'); return null; }
      if (!valid) { if (owner) retire(owner); return null; }
      if (current(owner) && owner.lease === lease && owner.access === access) return owner.handle;
      if (owner) retire(owner);
      reset();

      let store;
      try { store = access.storageFor(lease); }
      catch (error) { if (access.isCurrent(lease)) report(error, 'storage'); return null; }
      if (!store) return null;
      const candidate = { access, lease, store, retired: false, handle: null };
      candidate.handle = Object.freeze({
        isCurrent: () => current(candidate),
        read: name => read(candidate, name),
        write: (name, value) => write(candidate, name, value),
      });
      owner = candidate;
      generation += 1;
      let registered = false;
      try { registered = access.registerDisposer(lease, () => retire(candidate)); }
      catch (error) { if (current(candidate)) report(error, 'register-disposer'); }
      if (!registered || !current(candidate)) { retire(candidate); return null; }

      let editorMode = 'rich';
      let mdSub = 'split';
      let newSessionProvider = 'claude';
      const savedMode = read(candidate, 'pe_editor_mode');
      if (savedMode === 'rich' || savedMode === 'markdown') editorMode = savedMode;
      const savedSub = read(candidate, 'pe_md_sub');
      if (savedSub === 'edit' || savedSub === 'preview' || savedSub === 'split') mdSub = savedSub;
      const savedProvider = read(candidate, 'ctmPromptNewSessionProvider');
      if (savedProvider === 'claude' || savedProvider === 'codex') newSessionProvider = savedProvider;
      const collapsedLifecycle = setFromJson(candidate, 'pe_collapsed_lifecycle');
      const domainNavExpanded = read(candidate, 'pe_domain_nav_expanded') === '1';
      const expandedGroups = setFromJson(candidate, 'pe_expanded_groups');
      if (!current(candidate)) { retire(candidate); return null; }
      Object.assign(state, { editorMode, mdSub, newSessionProvider, collapsedLifecycle, domainNavExpanded, expandedGroups });
      return candidate.handle;
    }

    function ensureOwner() {
      const before = generation;
      const preferenceOwner = ensure();
      if (preferenceOwner && generation !== before) {
        options.applyEditorMode();
        const select = doc.getElementById('pe-new-session-provider');
        if (select) select.value = state.newSessionProvider;
      }
      return preferenceOwner;
    }

    function captureAttempt() {
      try { const access = getAccess(); return { access, lease: access && access.capture() }; }
      catch { return { access: null, lease: null }; }
    }

    function attemptCurrent(attempt) {
      if (!attempt.lease) return true;
      try {
        return attempt.access === getAccess() && attempt.access.capture() === attempt.lease
          && attempt.access.isCurrent(attempt.lease);
      } catch { return false; }
    }

    function beginControl() {
      const attempt = captureAttempt();
      const preferenceOwner = ensureOwner();
      return { preferenceOwner, stale: !attemptCurrent(attempt) };
    }

    function writePreference(preferenceOwner, name, value) {
      return !!preferenceOwner && preferenceOwner.write(name, value) === true;
    }

    function setEditorMode(mode) {
      const { preferenceOwner, stale } = beginControl();
      if (stale) return;
      if (mode !== 'rich' && mode !== 'markdown') return;
      if (mode === state.editorMode) { options.applyEditorMode(); return; }
      const editorDiv = doc.getElementById('pe-editor');
      const textarea = doc.getElementById('pe-md-input');
      const flushedMdHtml = state.editorMode === 'markdown' ? options.flushMdRender() : null;
      if (mode === 'markdown') {
        if (textarea && editorDiv) textarea.value = options.htmlToMarkdown(options.richEditorHtml());
      } else if (textarea && editorDiv) {
        const text = String(textarea.value || '');
        editorDiv.innerHTML = typeof flushedMdHtml === 'string' && options.getMdRenderedText() === text
          ? flushedMdHtml : options.markdownToHtml(text);
      }
      state.editorMode = mode;
      writePreference(preferenceOwner, 'pe_editor_mode', mode);
      options.applyEditorMode();
      options.scheduleAutoSave();
    }

    function setMdSub(sub) {
      const { preferenceOwner, stale } = beginControl();
      if (stale) return;
      state.mdSub = sub;
      writePreference(preferenceOwner, 'pe_md_sub', sub);
      options.applyEditorMode();
    }

    async function toggleGroup(parentId) {
      const { preferenceOwner, stale } = beginControl();
      if (stale) return;
      if (!preferenceOwner) return;
      if (state.expandedGroups.has(parentId)) {
        state.expandedGroups.delete(parentId);
        writePreference(preferenceOwner, 'pe_expanded_groups', JSON.stringify([...state.expandedGroups]));
        options.renderPromptList();
      } else {
        try {
          const children = await options.promptRequest(`/prompts/${parentId}/children`);
          if (!preferenceOwner.isCurrent()) return;
          state.childrenCache[parentId] = children;
          state.expandedGroups.add(parentId);
          writePreference(preferenceOwner, 'pe_expanded_groups', JSON.stringify([...state.expandedGroups]));
          options.renderPromptList();
        } catch (error) {
          if (!preferenceOwner.isCurrent()) return;
          options.showPromptActionError('Could not load sub-prompts', error);
        }
      }
    }

    function toggleLifecycleSection(status) {
      const { preferenceOwner, stale } = beginControl();
      if (stale) return;
      if (state.collapsedLifecycle.has(status)) state.collapsedLifecycle.delete(status);
      else state.collapsedLifecycle.add(status);
      writePreference(preferenceOwner, 'pe_collapsed_lifecycle', JSON.stringify([...state.collapsedLifecycle]));
      options.renderPromptList();
    }

    function toggleDomainNavExpanded() {
      const { preferenceOwner, stale } = beginControl();
      if (stale) return;
      state.domainNavExpanded = !state.domainNavExpanded;
      writePreference(preferenceOwner, 'pe_domain_nav_expanded', state.domainNavExpanded ? '1' : '0');
      options.renderDomainNav();
    }

    function saveNewSessionProvider(provider) {
      const { preferenceOwner, stale } = beginControl();
      if (stale) return;
      if (provider !== 'claude' && provider !== 'codex') return;
      state.newSessionProvider = provider;
      writePreference(preferenceOwner, 'ctmPromptNewSessionProvider', provider);
      const select = doc.getElementById('pe-new-session-provider');
      if (select) select.value = provider;
    }

    function restoreNewSessionProvider() {
      const { stale } = beginControl();
      if (stale) return;
      const select = doc.getElementById('pe-new-session-provider');
      if (select && (state.newSessionProvider === 'claude' || state.newSessionProvider === 'codex')) {
        select.value = state.newSessionProvider;
      }
    }

    return Object.freeze({
      ensureOwner, writePreference, setEditorMode, setMdSub, toggleGroup,
      toggleLifecycleSection, toggleDomainNavExpanded, saveNewSessionProvider,
      restoreNewSessionProvider,
    });
  }

  return { createPePrivatePreferences };
});

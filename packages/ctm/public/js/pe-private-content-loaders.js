'use strict';

// PEPrivateContentLoaders: the bootstrap loaders of the Prompt Editor content lifetime module --
// split out of public/js/pe-private-content-lifetime.js when that file reached its file-size
// ceiling, the same UMD-sibling pattern as public/js/pe-private-backup-view.js (which was split out
// of the same file) and public/js/history-page-fetch.js.
//
// createContentLoaders(deps) is handed ONCE the owner/lease helpers and page bindings its bodies
// read by name (api, doc, state, captureOwner, latest, verify, fetchJson, ...) -- exactly the
// closure names create() binds -- so every moved body is verbatim. The group owns no state of its
// own: each loader re-checks its owner/lease through those helpers before and after every write.

(function exposePePrivateContentLoaders(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PEPrivateContentLoaders = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  function createContentLoaders(deps) {
    const {
      api, applySettingsFont, applySettingsZoom, bootstrapCurrent, captureOwner, defaultFont, doc, escapeHtml,
      fetchJson, formatTimeAgo, getPreferenceOwner, invalidateSearch, isCurrent, latest, makeController,
      refreshPrompts, renderFolders, renderPrompts, state, verify,
    } = deps;

    async function fetchBootstrapJson(bootstrapContext, kind, requestUrl, requestOptions = {}) {
      const child = captureOwner(kind, bootstrapContext);
      const controller = makeController(child.owner);
      try {
        if (!(await verify(child, kind)) || !latest(child, kind)) return null;
        let data;
        try { data = await fetchJson(child, kind, requestUrl, controller, requestOptions); }
        catch (error) {
          if (error && error.code === 'private_scope_invalidated') return null;
          if (!(await verify(child, kind)) || !latest(child, kind)) return null;
          return { context: child, error };
        }
        if (!(await verify(child, kind)) || !latest(child, kind)) return null;
        return { context: child, data };
      } finally {
        if (controller) child.owner.controllers.delete(controller);
      }
    }

    function contextCurrent(context, kind) {
      return !!context && latest(context, kind);
    }

    async function loadPromptEditorSettings(bootstrapContext) {
      const targets = {
        editor: doc.getElementById('pe-editor'),
        zoom: doc.getElementById('pe-zoom-select'),
        font: doc.getElementById('pe-font-select'),
      };
      const targetsCurrent = () => doc.getElementById('pe-editor') === targets.editor
        && doc.getElementById('pe-zoom-select') === targets.zoom
        && doc.getElementById('pe-font-select') === targets.font;
      try {
        const result = await fetchBootstrapJson(bootstrapContext, 'bootstrapSettings', api('/settings?prefix=ui_pe_'));
        if (!result || !contextCurrent(result.context, 'bootstrapSettings')
            || !(await verify(bootstrapContext, 'bootstrap')) || !bootstrapCurrent(bootstrapContext)
            || !targetsCurrent()) return false;
        if (result.error) {
          if (contextCurrent(result.context, 'bootstrapSettings')
              && await verify(bootstrapContext, 'bootstrap') && bootstrapCurrent(bootstrapContext)
              && targetsCurrent() && typeof applySettingsFont === 'function') {
            applySettingsFont(defaultFont, targets);
            if (!contextCurrent(result.context, 'bootstrapSettings') || !bootstrapCurrent(bootstrapContext)
                || !targetsCurrent()) return false;
          }
          return false;
        }
        const data = result.data || {};
        if (data.ui_pe_editor_zoom && typeof applySettingsZoom === 'function') {
          applySettingsZoom(parseInt(data.ui_pe_editor_zoom), targets);
          if (!contextCurrent(result.context, 'bootstrapSettings') || !bootstrapCurrent(bootstrapContext)
              || !targetsCurrent()) return false;
        }
        if (typeof applySettingsFont === 'function') {
          applySettingsFont(data.ui_pe_editor_font || defaultFont, targets);
          if (!contextCurrent(result.context, 'bootstrapSettings') || !bootstrapCurrent(bootstrapContext)
              || !targetsCurrent()) return false;
        }
        return true;
      } catch (_) {
        return false;
      }
    }

    async function loadHarvestStats(bootstrapContext) {
      const targets = {
        prompts: doc.getElementById('pe-status-prompts'),
        patterns: doc.getElementById('pe-status-patterns'),
        harvest: doc.getElementById('pe-status-harvest'),
      };
      const stillTargeted = () => Object.entries(targets).every(([id, element]) =>
        !element || doc.getElementById(`pe-status-${id}`) === element);
      try {
        const result = await fetchBootstrapJson(bootstrapContext, 'bootstrapHarvest', api('/harvest/stats'));
        if (!result || !contextCurrent(result.context, 'bootstrapHarvest')
            || !(await verify(bootstrapContext, 'bootstrap')) || !bootstrapCurrent(bootstrapContext)
            || !stillTargeted()) return false;
        if (result.error) {
          // A failed stats read is not a warning —
          // the row OMITS what it cannot show ("Stats temporarily unavailable" / "Prompts: ?" /
          // "Patterns: ?" / "Last harvest: unavailable" are all gone). The success path below puts
          // each item back, so a later good read is visible again.
          for (const element of Object.values(targets)) {
            if (element && element.style) element.style.display = 'none';
            if (!contextCurrent(result.context, 'bootstrapHarvest') || !bootstrapCurrent(bootstrapContext)
                || !stillTargeted()) return false;
          }
          return false;
        }
        const stats = result.data || {};
        const lastHarvest = stats.lastScanAt ? formatTimeAgo(stats.lastScanAt) : 'never';
        if (!contextCurrent(result.context, 'bootstrapHarvest') || !bootstrapCurrent(bootstrapContext) || !stillTargeted()) return false;
        if (targets.prompts) { if (targets.prompts.style) targets.prompts.style.display = ''; targets.prompts.textContent = `Prompts: ${stats.promptCount}`; }
        if (!contextCurrent(result.context, 'bootstrapHarvest') || !bootstrapCurrent(bootstrapContext)
            || !stillTargeted()) return false;
        if (targets.patterns) { if (targets.patterns.style) targets.patterns.style.display = ''; targets.patterns.textContent = `Patterns: ${stats.patternCount}`; }
        if (!contextCurrent(result.context, 'bootstrapHarvest') || !bootstrapCurrent(bootstrapContext)
            || !stillTargeted()) return false;
        if (targets.harvest) { if (targets.harvest.style) targets.harvest.style.display = ''; targets.harvest.textContent = `Last harvest: ${stats.lastScanAt ? lastHarvest : 'never'}`; }
        return true;
      } catch (_) {
        return false;
      }
    }

    async function loadPatternSuggestions(bootstrapContext) {
      const container = doc.getElementById('pe-pattern-suggestions');
      if (!container) return false;
      try {
        const result = await fetchBootstrapJson(bootstrapContext, 'bootstrapPatterns', api('/prompts/pattern-suggestions'));
        if (!result || !contextCurrent(result.context, 'bootstrapPatterns')
            || !(await verify(bootstrapContext, 'bootstrap')) || !bootstrapCurrent(bootstrapContext)
            || doc.getElementById('pe-pattern-suggestions') !== container) return false;
        if (result.error) return false;
        const suggestions = result.data && result.data.suggestions;
        if (!suggestions || !suggestions.length) return true;
        const items = suggestions.map(item => {
          const text = (item.example_text || item.normalized_text || '').slice(0, 60);
          return `<div class="domain-nav-item" style="font-size:11px;" onclick="PE.savePatternAsPrompt(${item.id})" title="Used ${item.frequency}x — click to save as prompt"><span class="domain-nav-icon">&#128161;</span><span class="domain-nav-label" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(text)}</span><span class="domain-nav-count">${item.frequency}x</span></div>`;
        }).join('');
        if (!contextCurrent(result.context, 'bootstrapPatterns') || !bootstrapCurrent(bootstrapContext)
            || doc.getElementById('pe-pattern-suggestions') !== container) return false;
        container.innerHTML = `<div class="domain-nav-section">Suggested Prompts</div>${items}`;
        return true;
      } catch (_) { return false; }
    }

    async function loadDomainStatsAndMaybeAutoTag(bootstrapContext) {
      try {
        const statsResult = await fetchBootstrapJson(bootstrapContext, 'bootstrapDomain', api('/prompts/domain-stats'));
        if (!statsResult || !contextCurrent(statsResult.context, 'bootstrapDomain')
            || !(await verify(bootstrapContext, 'bootstrap')) || !bootstrapCurrent(bootstrapContext)) return false;
        if (statsResult.error) return false;
        const domains = statsResult.data && statsResult.data.domains || {};
        state.domainStats = domains;
        if (!contextCurrent(statsResult.context, 'bootstrapDomain') || !bootstrapCurrent(bootstrapContext)) return false;
        const keys = Object.keys(domains);
        if (keys.length <= 1 && keys[0] === 'general') {
          const tagged = await fetchBootstrapJson(bootstrapContext, 'bootstrapDomain', api('/prompts/auto-tag'), { method: 'POST' });
          if (!tagged || !contextCurrent(tagged.context, 'bootstrapDomain')
              || !(await verify(bootstrapContext, 'bootstrap')) || !bootstrapCurrent(bootstrapContext)) return false;
          if (tagged.error) return false;
          if (typeof refreshPrompts === 'function') return refreshPrompts(bootstrapContext);
        }
        return true;
      } catch (_) { return false; }
    }

    function capturedPreferenceOwner(owner) {
      if (typeof getPreferenceOwner !== 'function' || !isCurrent(owner)) return null;
      try { return getPreferenceOwner(); } catch (_) { return null; }
    }

    async function loadFolders(bootstrapContext = null) {
      const ctx = captureOwner('folders', bootstrapContext);
      const owner = ctx.owner;
      const sequence = ctx.sequence;
      const captured = { owner, sequence };
      const controller = makeController(owner);
      try {
        if (!(await verify(captured, 'folders'))) return;
        const response = await fetchJson(captured, 'folders', api('/folders'), controller);
        if (!Array.isArray(response)) throw new Error('Folder list is temporarily unavailable');
        if (!(await verify(captured, 'folders')) || !latest(captured, 'folders')) return;
        state.folders = response;
        if (!isCurrent(owner) || !latest(captured, 'folders')) return;
        if (typeof renderFolders === 'function') renderFolders();
        if (!isCurrent(owner) || !latest(captured, 'folders')) return;
      } catch (error) {
        if (!isCurrent(owner) || !latest(captured, 'folders')
            || (error && error.code === 'private_scope_invalidated')) return;
        throw error;
      } finally {
        if (controller) owner.controllers.delete(controller);
      }
    }

    async function loadPrompts(bootstrapContext = null) {
      const ctx = captureOwner('prompts', bootstrapContext);
      const owner = ctx.owner;
      const sequence = ctx.sequence;
      const captured = { owner, sequence };
      const currentPromptId = state.currentPromptId;
      const searchField = doc.getElementById('pe-prompt-search');
      const lifecycleField = doc.getElementById('pe-lifecycle-filter');
      const editorTargets = Object.fromEntries([
        'pe-meta-bar', 'pe-editor-toolbar', 'pe-editor-wrapper', 'pe-editor-empty',
      ].map(id => [id, doc.getElementById(id)]));
      const controller = makeController(owner);
      const stagedChildren = new Map();
      const prunedGroups = new Set();
      try {
        if (!(await verify(captured, 'prompts'))) return;
        if (!latest(captured, 'prompts')) return;
        const currentFolderId = state.currentFolderId;
        const starredFilter = state.starredFilter;
        const search = searchField?.value;
        const lifecycle = lifecycleField?.value;
        if (!latest(captured, 'prompts')) return;
        const preferenceOwner = capturedPreferenceOwner(owner);
        if (!latest(captured, 'prompts')) return;
        const groups = state.expandedGroups;
        const childrenCache = state.childrenCache;
        if (typeof invalidateSearch === 'function') {
          if (!latest(captured, 'prompts')) return;
          invalidateSearch();
          if (!latest(captured, 'prompts')) return;
        }
        const query = [];
        if (starredFilter) query.push('starred=1');
        if (currentFolderId) query.push(`folder_id=${currentFolderId}`);
        if (search) query.push(`search=${encodeURIComponent(search)}`);
        if (lifecycle) query.push(`lifecycle_status=${lifecycle}`);
        const prompts = await fetchJson(captured, 'prompts', api(`/prompts${query.length ? '?' + query.join('&') : ''}`), controller);
        if (!Array.isArray(prompts)) throw new Error('Prompt list is temporarily unavailable');
        if (!(await verify(captured, 'prompts')) || !latest(captured, 'prompts')) return;

        if (preferenceOwner && preferenceOwner.isCurrent()
            && state.expandedGroups === groups && state.childrenCache === childrenCache
            && groups && groups.size > 0) {
          const pending = [];
          for (const parentId of groups) {
            const parent = prompts.find(prompt => prompt.id === parentId);
            if (parent && parent.child_count > 0) {
              pending.push(fetchJson(captured, 'prompts', api(`/prompts/${parentId}/children`), controller)
                .then(children => {
                  if (latest(captured, 'prompts') && preferenceOwner.isCurrent()
                      && state.expandedGroups === groups && state.childrenCache === childrenCache) {
                    stagedChildren.set(parentId, Array.isArray(children) ? children : []);
                  }
                })
                .catch(error => {
                  if (latest(captured, 'prompts') && preferenceOwner.isCurrent()
                      && state.expandedGroups === groups && state.childrenCache === childrenCache
                      && !(error && error.code === 'private_scope_invalidated')) {
                    prunedGroups.add(parentId);
                  }
                }));
            } else {
              prunedGroups.add(parentId);
            }
          }
          if (pending.length) await Promise.all(pending);
        }
        if (!(await verify(captured, 'prompts')) || !latest(captured, 'prompts')) return;
        state.prompts = prompts;
        if (preferenceOwner && preferenceOwner.isCurrent()
            && state.expandedGroups === groups && state.childrenCache === childrenCache) {
          for (const parentId of prunedGroups) {
            groups.delete(parentId);
            delete childrenCache[parentId];
          }
          for (const [parentId, children] of stagedChildren) childrenCache[parentId] = children;
          if (prunedGroups.size) preferenceOwner.write('pe_expanded_groups', JSON.stringify([...groups]));
        }
        if (!latest(captured, 'prompts')) return;
        if (typeof renderPrompts === 'function') renderPrompts();
        if (!latest(captured, 'prompts')) return;

        if (currentPromptId && state.currentPromptId === currentPromptId) {
          const still = prompts.find(prompt => prompt.id === currentPromptId);
          let foundInGroup = false;
          if (!still) {
            for (const children of Object.values(childrenCache || {})) {
              if (Array.isArray(children) && children.find(child => child.id === currentPromptId)) {
                foundInGroup = true;
                break;
              }
            }
          }
          if (!still && !foundInGroup && latest(captured, 'prompts')) {
            state.currentPromptId = null;
            for (const [id, display] of Object.entries({
              'pe-meta-bar': 'none', 'pe-editor-toolbar': 'none', 'pe-editor-wrapper': 'none',
              'pe-editor-empty': '',
            })) {
              if (!latest(captured, 'prompts')) return;
              const element = editorTargets[id];
              if (element && doc.getElementById(id) === element) element.style.display = display;
            }
          }
        }
      } catch (error) {
        if (!isCurrent(owner) || !latest(captured, 'prompts')
            || (error && error.code === 'private_scope_invalidated')) return;
        throw error;
      } finally {
        if (controller) owner.controllers.delete(controller);
      }
    }

    return Object.freeze({
      fetchBootstrapJson, contextCurrent, loadPromptEditorSettings, loadHarvestStats, loadPatternSuggestions,
      loadDomainStatsAndMaybeAutoTag, capturedPreferenceOwner, loadFolders, loadPrompts,
    });
  }

  return Object.freeze({ createContentLoaders });
});

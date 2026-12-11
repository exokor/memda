'use strict';

(function exposePrivateHistorySkillActions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePrivateHistorySkillActions = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createModule() {
  function createPrivateHistorySkillActions(dependencies = {}) {
    const getState = () => dependencies.getState ? dependencies.getState() : dependencies.state;
    const captureLease = () => dependencies.captureLease?.() || null;
    const isLeaseCurrent = (lease) => Boolean(lease && dependencies.isCurrent?.(lease) === true);
    const currentPromptHistory = () => getState()?.promptHistory;
    const currentSkillPicker = () => getState()?.skillPicker;

    function scopeError() {
      return dependencies.privateScopeChangedError?.()
        || Object.assign(new Error('Private phone data is paused. Verify this phone and CTM identity, then retry.'), { code: 'private_scope_changed' });
    }

    function normalizePromptHistoryEntries(items) {
      const out = [];
      const seen = new Set();
      for (const item of items || []) {
        const text = String(item?.text || item?.message || item?.content || item || '');
        if (!text.trim()) continue;
        const timestamp = item?.timestamp || item?.created_at || item?.createdAt || '';
        const key = `${timestamp}\n${text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ text, timestamp });
      }
      return out;
    }

    function historyOwnerCurrent(lease, sessionId, requestSeq = null) {
      const history = currentPromptHistory();
      return isLeaseCurrent(lease) && history?.lease === lease && history.sessionId === sessionId
        && (requestSeq === null || history.requestSeq === requestSeq);
    }

    function resetPromptHistory(sessionId) {
      const state = getState();
      const history = state?.promptHistory;
      if (!history) return false;
      const cleanSessionId = sessionId ? String(sessionId) : null;
      const lease = cleanSessionId ? captureLease() : null;
      history.lease = lease;
      history.sessionId = cleanSessionId;
      history.prompts = [];
      history.index = -1;
      history.draft = '';
      history.loading = false;
      history.loaded = false;
      history.requestSeq += 1;
      history.applying = false;
      history.loadPromise = null;
      history.loadLease = null;
      history.loadSessionId = null;
      history.loadRequestSeq = null;
      updatePromptHistoryStrip({ hide: true });
      return true;
    }

    function promptHistoryFromTimeline() {
      const state = getState();
      return normalizePromptHistoryEntries((state?.detail?.messages || []).filter((item) => {
        const raw = String(item?.role || item?.eventType || item?.data?.type || item?.type || '').toLowerCase();
        return raw === 'user' || raw === 'human' || raw === 'phone';
      }).map((item) => ({
        text: dependencies.messageText?.(item) || item?.text || item?.message || item?.content || '',
        timestamp: item?.timestamp || item?.created_at || item?.createdAt || '',
      })));
    }

    function seedPromptHistoryFromTimeline() {
      const state = getState();
      const history = state?.promptHistory;
      const sessionId = String(state?.activeSession?.id || '');
      if (!sessionId || history?.sessionId !== sessionId || history.lease !== captureLease() || !isLeaseCurrent(history.lease)) return false;
      const prompts = promptHistoryFromTimeline();
      if (prompts.length > history.prompts.length) history.prompts = prompts;
      return true;
    }

    async function warmPromptHistory(card, options = {}) {
      const sessionId = String(card?.id || '');
      if (!sessionId) return [];
      const lease = captureLease();
      if (!isLeaseCurrent(lease)) throw scopeError();
      let history = currentPromptHistory();
      if (history.sessionId !== sessionId || history.lease !== lease) {
        resetPromptHistory(sessionId);
        history = currentPromptHistory();
      }
      if (!historyOwnerCurrent(lease, sessionId)) throw scopeError();
      seedPromptHistoryFromTimeline();
      if (history.loaded && !options.refresh) return history.prompts;
      if (history.loading && history.loadPromise && history.loadLease === lease
        && history.loadSessionId === sessionId && history.loadRequestSeq === history.requestSeq) return history.loadPromise;

      const requestSeq = history.requestSeq + 1;
      history.requestSeq = requestSeq;
      history.loading = true;
      history.loadLease = lease;
      history.loadSessionId = sessionId;
      history.loadRequestSeq = requestSeq;
      const isCurrentRequest = () => historyOwnerCurrent(lease, sessionId, requestSeq);
      const promise = Promise.resolve().then(() => {
        if (!isCurrentRequest()) return null;
        return dependencies.api(`/api/session/prompts?id=${encodeURIComponent(sessionId)}`);
      }).then((data) => {
        if (!isCurrentRequest()) return [];
        if (data === null || data === undefined) throw new Error('Prompt history response was unavailable.');
        const prompts = normalizePromptHistoryEntries(data?.prompts || []);
        if (prompts.length >= history.prompts.length) history.prompts = prompts;
        history.loaded = true;
        return history.prompts;
      }).catch((err) => {
        if (isCurrentRequest()) history.loaded = history.prompts.length > 0;
        throw err;
      }).finally(() => {
        if (isCurrentRequest() && history.loadLease === lease && history.loadRequestSeq === requestSeq) {
          history.loading = false;
          history.loadPromise = null;
          history.loadLease = null;
          history.loadSessionId = null;
          history.loadRequestSeq = null;
        }
      });
      history.loadPromise = promise;
      return promise;
    }

    function promptHistoryMeta() {
      const history = currentPromptHistory();
      const prompts = history?.prompts || [];
      const index = history?.index ?? -1;
      if (index < 0 || !prompts.length) return '';
      return `Prompt ${index + 1} of ${prompts.length}. Tap Edit to open the keyboard, or Send to reuse it.`;
    }

    function updatePromptHistoryStrip(options = {}) {
      const strip = dependencies.getElementById?.('prompt-history-strip');
      if (!strip) return false;
      const history = currentPromptHistory();
      if (options.hide || !history || history.index < 0) {
        strip.hidden = true;
        return true;
      }
      const prompts = history.prompts || [];
      const index = history.index;
      strip.hidden = false;
      const title = dependencies.getElementById?.('prompt-history-title');
      const meta = dependencies.getElementById?.('prompt-history-meta');
      if (title) title.textContent = 'Recalled prompt';
      if (meta) meta.textContent = promptHistoryMeta();
      const prev = dependencies.getElementById?.('prompt-history-prev');
      const next = dependencies.getElementById?.('prompt-history-next');
      if (prev) prev.disabled = index <= 0;
      if (next) next.disabled = index < 0 || index >= prompts.length;
      return true;
    }

    function currentHistoryContext(input = dependencies.getComposerInput?.()) {
      const state = getState();
      const history = state?.promptHistory;
      const lease = captureLease();
      const sessionId = String(history?.sessionId || '');
      return Boolean(input && sessionId && historyOwnerCurrent(lease, sessionId)
        && dependencies.getComposerInput?.() === input
        && (!dependencies.isHistorySessionCurrent || dependencies.isHistorySessionCurrent(input, sessionId)));
    }

    function finishPromptHistoryEditing() {
      const input = dependencies.getComposerInput?.();
      if (!currentHistoryContext(input)) return false;
      const text = dependencies.getComposerText?.(input) || '';
      dependencies.setComposerText?.(text, { input, focus: true, cursor: text.length });
      dependencies.setComposerStatus?.('Editing recalled prompt.', 'ok', input);
      return true;
    }

    function closePromptHistoryStrip() {
      const input = dependencies.getComposerInput?.();
      if (!currentHistoryContext(input)) return false;
      const history = currentPromptHistory();
      history.index = -1;
      history.draft = input ? dependencies.getComposerText?.(input) || '' : '';
      updatePromptHistoryStrip({ hide: true });
      dependencies.setComposerStatus?.('Prompt history controls hidden.', '', input);
      return true;
    }

    function setComposerTextFromHistory(text, options = {}, input = dependencies.getComposerInput?.()) {
      if (!currentHistoryContext(input)) return false;
      const history = currentPromptHistory();
      history.applying = true;
      try {
        dependencies.setComposerText?.(text || '', { input, focus: options.focus === true, cursor: options.focus === true ? undefined : false });
        if (options.focus !== true && dependencies.getActiveElement?.() === input) input.blur?.();
        dependencies.autoSizeComposer?.(input);
        hideMobileSkillPicker();
        dependencies.updateComposerState?.(input);
        updatePromptHistoryStrip();
      } finally {
        history.applying = false;
      }
      return true;
    }

    function applyPromptHistoryNavigation(direction, input = dependencies.getComposerInput?.()) {
      if (!currentHistoryContext(input)) return false;
      const history = currentPromptHistory();
      const prompts = history.prompts || [];
      if (!prompts.length) return false;
      const clean = direction === 'next' ? 'next' : 'previous';
      if (history.index < 0) {
        history.draft = dependencies.getComposerText?.(input) || '';
        if (clean === 'next') {
          dependencies.setComposerStatus?.('No newer prompt yet.', '', input);
          return true;
        }
        history.index = prompts.length - 1;
      } else if (clean === 'previous') {
        history.index = Math.max(0, history.index - 1);
      } else {
        history.index += 1;
        if (history.index >= prompts.length) {
          history.index = -1;
          setComposerTextFromHistory(history.draft || '', {}, input);
          updatePromptHistoryStrip({ hide: true });
          dependencies.setComposerStatus?.(history.draft ? 'Draft restored.' : 'Back to current draft.', 'ok', input);
          return true;
        }
      }
      const selected = prompts[history.index];
      setComposerTextFromHistory(selected?.text || '', {}, input);
      dependencies.setComposerStatus?.(clean === 'previous' ? 'Previous prompt loaded.' : 'Next prompt loaded.', 'ok', input);
      return true;
    }

    function sendPromptHistoryToSession(direction) {
      const state = getState();
      const card = state?.activeSession;
      const sessionId = String(card?.id || '');
      const input = dependencies.getComposerInput?.();
      const lease = captureLease();
      if (!card || !sessionId || state.controlSending || !isLeaseCurrent(lease) || !input
        || (dependencies.isHistorySessionCurrent && !dependencies.isHistorySessionCurrent(input, sessionId))) return Promise.resolve(false);
      const inputId = String(input.id || '');
      const originalText = dependencies.getComposerText?.(input) || '';
      const clean = direction === 'next' ? 'next' : 'previous';
      dependencies.hideSendMenu?.();
      const history = currentPromptHistory();
      if (history.sessionId !== sessionId || history.lease !== lease) resetPromptHistory(sessionId);
      seedPromptHistoryFromTimeline();
      if (applyPromptHistoryNavigation(clean, input)) return Promise.resolve(true);
      dependencies.setControlStatus?.('Loading prompt history...', '');
      let load;
      try { load = warmPromptHistory(card, { refresh: true }); }
      catch (err) { load = Promise.reject(err); }
      const requestSeq = currentPromptHistory().requestSeq;
      const ownsWaiter = () => isLeaseCurrent(lease) && state.activeSession?.id === sessionId
        && String(input.id || '') === inputId && dependencies.getComposerInput?.() === input
        && (dependencies.getComposerText?.(input) || '') === originalText
        && (!dependencies.isHistorySessionCurrent || dependencies.isHistorySessionCurrent(input, sessionId))
        && historyOwnerCurrent(lease, sessionId, requestSeq);
      return Promise.resolve(load).then(() => {
        if (!ownsWaiter()) return false;
        if (!applyPromptHistoryNavigation(clean, input)) dependencies.setControlStatus?.('No previous prompts found for this session.', '');
        return true;
      }).catch((err) => {
        if (!ownsWaiter()) return false;
        dependencies.setControlStatus?.(err?.message || 'Could not load prompt history.', 'error');
        return false;
      });
    }

    function normalizeMobileSkillItems(payload) {
      const raw = Array.isArray(payload) ? payload
        : Array.isArray(payload?.skills) ? payload.skills
          : Array.isArray(payload?.items) ? payload.items : [];
      const seen = new Set();
      const out = [];
      for (const item of raw) {
        const name = dependencies.sanitizeSkillName?.(item?.name || item) || '';
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push({ ...((item && typeof item === 'object') ? item : {}), name });
      }
      return out;
    }

    function skillTargetForInput(input) {
      const target = dependencies.getSkillTargetForInput?.(input) || getState()?.activeSession || {};
      return {
        sessionId: String(target.id || target.sessionId || ''),
        agent: String(target.agent || target.provider || ''),
        provider: String(target.provider || ''),
        cwd: String(target.cwd || target.project || target.projectPath || ''),
      };
    }

    function sameTrigger(left, right) {
      return Boolean(left && right && left.trigger === right.trigger && left.start === right.start
        && left.end === right.end && left.query === right.query);
    }

    function skillOperationCurrent(operation) {
      const picker = currentSkillPicker();
      if (!operation || !isLeaseCurrent(operation.lease) || !picker || picker.requestSeq !== operation.requestSeq
        || picker.input !== operation.input || picker.inputId !== operation.inputId || picker.lease !== operation.lease
        || picker.sessionId !== operation.target.sessionId || picker.agent !== operation.target.agent || picker.cwd !== operation.target.cwd
        || dependencies.getComposerInput?.() !== operation.input
        || (dependencies.isComposerInputCurrent && !dependencies.isComposerInputCurrent(operation.input))) return false;
      const currentTarget = skillTargetForInput(operation.input);
      if (currentTarget.sessionId !== operation.target.sessionId || currentTarget.agent !== operation.target.agent || currentTarget.cwd !== operation.target.cwd) return false;
      const text = dependencies.getComposerText?.(operation.input) || '';
      const selection = dependencies.getComposerSelection?.(operation.input) || { start: text.length, end: text.length };
      if (text !== operation.text || selection.start !== operation.selection.start || selection.end !== operation.selection.end) return false;
      return sameTrigger(dependencies.findSkillTriggerInText?.(text, selection.start, selection.end), operation.triggerInfo);
    }

    function clearSkillPickerFields(picker) {
      picker.visible = false;
      picker.items = [];
      picker.index = 0;
      picker.triggerInfo = null;
      picker.inputId = '';
      picker.input = null;
      picker.lease = null;
      picker.sessionId = '';
      picker.agent = '';
      picker.cwd = '';
      picker.text = '';
      picker.selectionStart = 0;
      picker.selectionEnd = 0;
      picker.context = null;
      picker.itemsContext = null;
      picker.itemElements = [];
    }

    function hideMobileSkillPicker() {
      const picker = currentSkillPicker();
      if (!picker) return false;
      picker.requestSeq += 1;
      clearSkillPickerFields(picker);
      renderMobileSkillPicker();
      return true;
    }

    function renderMobileSkillPicker() {
      const pickerState = currentSkillPicker();
      if (!pickerState) return false;
      const input = pickerState.inputId ? pickerState.input : null;
      const picker = dependencies.getSkillPickerElement?.(input) || null;
      for (const id of ['mobile-skill-picker', 'memda-skill-picker']) {
        const other = dependencies.getElementById?.(id);
        if (other && other !== picker) {
          other.hidden = true;
          other.textContent = '';
        }
      }
      if (!picker) return false;
      pickerState.itemElements = [];
      const items = pickerState.items || [];
      if (!pickerState.visible || !items.length) {
        picker.hidden = true;
        picker.textContent = '';
        return true;
      }
      picker.hidden = false;
      picker.textContent = '';
      const trigger = pickerState.triggerInfo?.trigger || '/';
      items.forEach((item, index) => {
        const button = dependencies.document?.createElement?.('button');
        if (!button) return;
        button.type = 'button';
        button.className = `mobile-skill-item${index === pickerState.index ? ' active' : ''}`;
        button.dataset.skillIndex = String(index);
        button.setAttribute('role', 'option');
        button.setAttribute('aria-selected', index === pickerState.index ? 'true' : 'false');
        const name = dependencies.document.createElement('span');
        name.className = 'mobile-skill-name';
        name.textContent = `${trigger}${item.name}`;
        button.appendChild(name);
        const meta = dependencies.document.createElement('span');
        meta.className = 'mobile-skill-meta';
        meta.textContent = item.frequency > 0 ? `${item.frequency}x` : (item.source || 'skill');
        button.appendChild(meta);
        const description = dependencies.document.createElement('span');
        description.className = 'mobile-skill-desc';
        description.textContent = item.description || item.source || '';
        button.appendChild(description);
        picker.appendChild(button);
        pickerState.itemElements[index] = button;
      });
      return true;
    }

    function updateMobileSkillPicker(input) {
      if (!input || !dependencies.isComposerInputCurrent?.(input)) return Promise.resolve(false);
      const lease = captureLease();
      if (!isLeaseCurrent(lease)) return Promise.resolve(false);
      const text = dependencies.getComposerText?.(input) || '';
      const selection = dependencies.getComposerSelection?.(input) || { start: text.length, end: text.length };
      const triggerInfo = dependencies.findSkillTriggerInText?.(text, selection.start, selection.end);
      if (!triggerInfo) {
        hideMobileSkillPicker();
        return Promise.resolve(false);
      }
      const target = skillTargetForInput(input);
      const picker = currentSkillPicker();
      const requestSeq = picker.requestSeq + 1;
      const operation = { lease, requestSeq, input, inputId: String(input.id || ''), target, text,
        selection: { start: selection.start, end: selection.end }, triggerInfo: { ...triggerInfo } };
      picker.requestSeq = requestSeq;
      picker.inputId = operation.inputId;
      picker.input = input;
      picker.lease = lease;
      picker.sessionId = target.sessionId;
      picker.agent = target.agent;
      picker.cwd = target.cwd;
      picker.text = text;
      picker.selectionStart = selection.start;
      picker.selectionEnd = selection.end;
      picker.triggerInfo = operation.triggerInfo;
      picker.context = operation;
      if (!picker.itemsContext || picker.itemsContext.sessionId !== target.sessionId || picker.itemsContext.agent !== target.agent
        || picker.itemsContext.cwd !== target.cwd || picker.itemsContext.trigger !== triggerInfo.trigger
        || picker.itemsContext.query !== triggerInfo.query || !sameTrigger(picker.itemsContext.triggerInfo, triggerInfo)) {
        picker.items = [];
        picker.itemElements = [];
        picker.visible = false;
      }
      const path = dependencies.mobileSkillAutocompletePath?.(triggerInfo.query, {
        id: target.sessionId, sessionId: target.sessionId, agent: target.agent, provider: target.provider, cwd: target.cwd, project: target.cwd,
      });
      if (!path) return Promise.resolve(false);
      return Promise.resolve().then(() => {
        if (!skillOperationCurrent(operation)) return null;
        return dependencies.api(path);
      }).then((payload) => {
        if (!skillOperationCurrent(operation)) return false;
        if (payload === null || payload === undefined) {
          hideMobileSkillPicker();
          return false;
        }
        const items = normalizeMobileSkillItems(payload);
        picker.items = items;
        picker.index = 0;
        picker.itemsContext = { sessionId: target.sessionId, agent: target.agent, cwd: target.cwd,
          trigger: operation.triggerInfo.trigger, query: operation.triggerInfo.query, triggerInfo: operation.triggerInfo };
        picker.visible = items.length > 0;
        renderMobileSkillPicker();
        return true;
      }).catch(() => {
        if (skillOperationCurrent(operation)) hideMobileSkillPicker();
        return false;
      });
    }

    function selectMobileSkillItem(index, control = null) {
      const picker = currentSkillPicker();
      const operation = picker?.context;
      if (!picker?.visible || !picker.items.length || !skillOperationCurrent(operation)) return false;
      const item = picker.items[index];
      if (!item) return false;
      if (control) {
        const pickerElement = dependencies.getSkillPickerElement?.(operation.input) || null;
        if (picker.itemElements?.[index] !== control || control.isConnected === false
          || (pickerElement && !pickerElement.contains(control))
          || (control.dataset?.skillIndex !== undefined && control.dataset.skillIndex !== String(index))) return false;
      }
      const applied = dependencies.applySkillCompletionToText?.(operation.text, operation.triggerInfo, item);
      if (!applied) return false;
      dependencies.setComposerText?.(applied.value, { input: operation.input, cursor: applied.cursor });
      dependencies.autoSizeComposer?.(operation.input);
      dependencies.setComposerStatus?.('', '', operation.input);
      dependencies.updateComposerState?.(operation.input);
      hideMobileSkillPicker();
      return true;
    }

    function handleMobileSkillKeydown(event, input) {
      const picker = currentSkillPicker();
      if (!picker?.visible || !picker.items.length || !skillOperationCurrent(picker.context) || input !== picker.input) return false;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        picker.index = Math.min(picker.index + 1, picker.items.length - 1);
        renderMobileSkillPicker();
        return true;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        picker.index = Math.max(picker.index - 1, 0);
        renderMobileSkillPicker();
        return true;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        selectMobileSkillItem(picker.index);
        return true;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        hideMobileSkillPicker();
        return true;
      }
      return false;
    }

    return Object.freeze({
      resetPromptHistory, normalizePromptHistoryEntries, seedPromptHistoryFromTimeline, warmPromptHistory,
      promptHistoryMeta, updatePromptHistoryStrip, finishPromptHistoryEditing, closePromptHistoryStrip,
      setComposerTextFromHistory, applyPromptHistoryNavigation, sendPromptHistoryToSession,
      normalizeMobileSkillItems, hideMobileSkillPicker, renderMobileSkillPicker, updateMobileSkillPicker,
      selectMobileSkillItem, handleMobileSkillKeydown,
    });
  }

  return Object.freeze({ createPrivateHistorySkillActions });
});

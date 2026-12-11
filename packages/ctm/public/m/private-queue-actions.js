'use strict';

(function exposePrivateQueueActions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePrivateQueueActions = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createModule() {
  function createPrivateQueueActions(dependencies = {}) {
    const getState = () => dependencies.getState ? dependencies.getState() : dependencies.state;
    const captureLease = () => dependencies.captureLease?.() || null;
    const leaseCurrent = (lease) => Boolean(lease && dependencies.isLeaseCurrent?.(lease) === true);

    function scopeError() {
      return dependencies.privateScopeChangedError?.()
        || Object.assign(new Error('Private phone data is paused. Verify this phone and CTM identity, then retry.'), { code: 'private_scope_changed' });
    }

    function captureOrigin(sessionId = undefined) {
      const lease = captureLease();
      const pane = getState()?.queueBuilder || null;
      return { lease, pane, sessionId: String(sessionId ?? pane?.sessionId ?? ''), queue: true };
    }

    function captureMutationOrigin() {
      return { lease: captureLease(), pane: null, sessionId: '', queue: false };
    }

    function isOriginCurrent(origin) {
      if (!origin || !leaseCurrent(origin.lease)) return false;
      if (!origin.queue) return true;
      const pane = getState()?.queueBuilder;
      return Boolean(pane && pane === origin.pane && pane.open === true
        && String(pane.sessionId || '') === origin.sessionId);
    }

    function mutationCurrent(origin, isOperationCurrent) {
      return isOriginCurrent(origin) && (typeof isOperationCurrent !== 'function' || isOperationCurrent() === true);
    }

    // Step-up ceremony removed: a mutation is one authorized send, so the runner
    // takes no step-up config — only its lease-fenced `{ origin, isOperationCurrent }` options.
    async function runMutation(action, options = {}) {
      const origin = options.origin || captureMutationOrigin();
      const isOperationCurrent = options.isOperationCurrent;
      if (!mutationCurrent(origin, isOperationCurrent)) throw scopeError();
      const result = await action();
      if (!mutationCurrent(origin, isOperationCurrent)) throw scopeError();
      return result;
    }

    function queueDraftPayload(pane) {
      return dependencies.makeDraftPayload?.(pane) || { mode: 'manual', items: [] };
    }

    function ownsQueueRecord(origin, token, field) {
      return isOriginCurrent(origin) && origin.pane?.[field] === token;
    }

    async function saveDraft(options = {}) {
      const origin = options.origin || captureOrigin();
      if (!isOriginCurrent(origin) || !origin.sessionId) return false;
      const pane = origin.pane;
      const serializedBody = JSON.stringify(queueDraftPayload(pane));
      const token = {};
      pane.saveOperationToken = token;
      if (!options.silent) {
        pane.saveBusyToken = token;
        dependencies.setBusy?.(origin, 'saving', true);
      }
      const isCurrentOperation = () => ownsQueueRecord(origin, token, 'saveOperationToken');
      try {
        const response = await runMutation(() => dependencies.api(`/api/queue-draft/${encodeURIComponent(origin.sessionId)}`, {
          method: 'PUT', body: JSON.parse(serializedBody),
        }), { origin, isOperationCurrent: isCurrentOperation });
        if (!ownsQueueRecord(origin, token, 'saveOperationToken')) return false;
        if (response === null || response === undefined) throw new Error('Queue draft response was unavailable.');
        if (!options.silent) dependencies.setStatus?.(origin, 'Queue draft saved.', 'ok');
        return true;
      } catch (err) {
        if (!ownsQueueRecord(origin, token, 'saveOperationToken')) return false;
        dependencies.setStatus?.(origin, dependencies.errorMessage?.(err, 'Could not save queue draft.') || 'Could not save queue draft.', 'error');
        if (options.report !== false) dependencies.reportError?.('mobile:queue-draft-save', err, { sessionId: origin.sessionId });
        throw err;
      } finally {
        if (ownsQueueRecord(origin, token, 'saveOperationToken')) {
          pane.saveOperationToken = null;
        }
        if (!options.silent && isOriginCurrent(origin) && pane.saveBusyToken === token) {
          pane.saveBusyToken = null;
          dependencies.setBusy?.(origin, 'saving', false);
        }
      }
    }

    async function loadDraft(sessionId) {
      const origin = captureOrigin(sessionId);
      if (!isOriginCurrent(origin) || !origin.sessionId) return false;
      const pane = origin.pane;
      const requestSeq = ++pane.requestSeq;
      origin.requestSeq = requestSeq;
      const current = () => isOriginCurrent(origin) && pane.requestSeq === requestSeq;
      dependencies.setBusy?.(origin, 'loading', true);
      dependencies.setStatus?.(origin, 'Loading queue draft...', '');
      try {
        const data = await dependencies.api(`/api/queue-draft/${encodeURIComponent(origin.sessionId)}`);
        if (!current()) return false;
        if (data === null || data === undefined) throw new Error('Queue draft response was unavailable.');
        const items = Array.isArray(data?.items) ? data.items : [];
        pane.mode = data?.mode === 'auto' ? 'auto' : 'manual';
        pane.items = items.map((item, index) => dependencies.normalizeItem(item, index));
        pane.editingIndex = -1;
        pane.editDraft = '';
        const pendingCount = dependencies.pendingEntries(pane).length;
        dependencies.setStatus?.(origin, items.length ? `${pendingCount} pending prompt${pendingCount === 1 ? '' : 's'} loaded.` : 'No queued prompts yet.');
        dependencies.render?.(origin);
        return true;
      } catch (err) {
        if (!current()) return false;
        pane.items = [];
        dependencies.setStatus?.(origin, err?.message || 'Could not load queue draft.', 'error');
        dependencies.render?.(origin);
        return false;
      } finally {
        if (current()) dependencies.setBusy?.(origin, 'loading', false);
      }
    }

    function captureSelectedRows(pane, selected) {
      return selected.map(({ item }, index) => {
        const payload = {
          title: item.title || `Prompt ${index + 1}`,
          text: dependencies.itemText(item),
          images: Array.isArray(item.images) ? item.images : [],
        };
        // Posting the pane's own id lets the engine (lib/queue-item.js:32 keeps a
        // supplied id) and every reader match the durable row to this draft row by identity.
        if (typeof item.id === 'string' && item.id) payload.id = item.id;
        return { item, fingerprint: JSON.stringify(item), payload };
      });
    }

    // A queue-draft echo or a queue-state delivery frame for the open pane reloads the
    // draft through the existing loadDraft path. Skipped (and retried on the next frame) while
    // the user is mid-operation, so a reload can never clobber an in-flight save/send or an
    // open edit. NOTE: the intended guard is "editingIndex != null", but the phone stores -1
    // (never null) for "no row being edited" (public/m/app.js:10862, :10835), so a literal
    // `!= null` guard would never reload at all. The guard therefore tests the index
    // (`>= 0`), which is the pane's own meaning of "an edit row is open" (app.js:10747).
    async function reloadIfIdle(sessionId) {
      const pane = getState()?.queueBuilder || null;
      if (!pane || pane.open !== true) return false;
      if (String(pane.sessionId || '') !== String(sessionId ?? '')) return false;
      const editing = Number.isInteger(pane.editingIndex) && pane.editingIndex >= 0;
      if (pane.saving || pane.sending || editing) return false;
      await loadDraft(pane.sessionId);
      return true;
    }

    async function sendQueue(options = {}) {
      const origin = options.origin || captureOrigin();
      if (!isOriginCurrent(origin)) return false;
      const pane = origin.pane;
      const pending = dependencies.pendingEntries(pane);
      if (!origin.sessionId || !pending.length) {
        dependencies.setStatus?.(origin, !origin.sessionId ? 'Open a session before sending a queue.' : 'No pending queue items to send.', 'error');
        return false;
      }
      const selectedEntries = options.all ? pending : pending.slice(0, 1);
      const selected = captureSelectedRows(pane, selectedEntries);
      const mode = options.all && selected.length > 1 ? 'auto' : 'manual';
      const itemsJson = JSON.stringify(selected.map((row) => row.payload));
      const token = {};
      pane.sendOperationToken = token;
      pane.sending = true;
      dependencies.render?.(origin);
      dependencies.setStatus?.(origin, mode === 'auto' ? `Sending ${selected.length} queued prompts...` : 'Sending next queued prompt...');
      const ownsSend = () => ownsQueueRecord(origin, token, 'sendOperationToken');
      try {
        const created = await runMutation(() => dependencies.api('/api/queues', {
          method: 'POST', body: { sessionId: origin.sessionId, mode, items: JSON.parse(itemsJson), idleTimeoutMs: 10000, autoStart: true },
        }), { origin, isOperationCurrent: ownsSend });
        if (!ownsSend()) return false;
        if (created === null || created === undefined) throw new Error('Queue create response was unavailable.');
        const createdItems = Array.isArray(created?.items) ? created.items : [];
        const hasActiveItem = createdItems.some((item) => ['pending', 'sending'].includes(String(item?.status || '').toLowerCase()));
        if (created?.status === 'running' && createdItems.length > 0 && !hasActiveItem) {
          await runMutation(async () => {
            try { return await dependencies.api(`/api/queues/${encodeURIComponent(origin.sessionId)}/next`, { method: 'POST' }); }
            catch (err) {
              if (isOriginCurrent(origin)) dependencies.warn?.('[mobile-queue] failed to advance queued prompt', err);
              return null;
            }
          }, { origin, isOperationCurrent: ownsSend });
          if (!ownsSend()) return false;
        }
        for (const selectedRow of selected) {
          if (pane.items.includes(selectedRow.item) && JSON.stringify(selectedRow.item) === selectedRow.fingerprint) {
            selectedRow.item.status = 'sent';
          }
        }
        if (!ownsSend()) return false;
        await saveDraft({ silent: true, origin });
        if (!ownsSend()) return false;
        dependencies.setStatus?.(origin, mode === 'auto' ? `Sent ${selected.length} queued prompts.` : 'Sent next queued prompt.', 'ok');
        return true;
      } catch (err) {
        if (!ownsSend()) return false;
        dependencies.setStatus?.(origin, dependencies.errorMessage?.(err, 'Could not start the queue.') || 'Could not start the queue.', 'error');
        return false;
      } finally {
        if (ownsSend()) {
          pane.sendOperationToken = null;
          pane.sending = false;
          dependencies.render?.(origin);
        }
      }
    }

    function retire() {
      const pane = getState()?.queueBuilder;
      if (!pane) return false;
      pane.requestSeq = (Number(pane.requestSeq) || 0) + 1;
      pane.open = false;
      pane.sessionId = '';
      pane.loading = false;
      pane.saving = false;
      pane.sending = false;
      pane.saveOperationToken = null;
      pane.saveBusyToken = null;
      pane.sendOperationToken = null;
      pane.error = '';
      pane.status = '';
      pane.statusKind = '';
      pane.mode = 'manual';
      pane.items = [];
      pane.editingIndex = -1;
      pane.editDraft = '';
      const element = dependencies.getElementById;
      const sheet = element?.('queue-builder-sheet');
      if (sheet) sheet.hidden = true;
      const list = element?.('queue-builder-list');
      if (list) {
        if (typeof list.replaceChildren === 'function') list.replaceChildren();
        else list.innerHTML = '';
      }
      const input = element?.('queue-builder-input');
      if (input) input.value = '';
      const subtitle = element?.('queue-builder-subtitle');
      if (subtitle) subtitle.textContent = '';
      const status = element?.('queue-builder-status');
      if (status) { status.textContent = ''; status.className = 'queue-builder-status'; }
      return true;
    }

    return Object.freeze({ captureOrigin, isOriginCurrent, runMutation, saveDraft, loadDraft, reloadIfIdle, sendQueue, retire });
  }

  return Object.freeze({ createPrivateQueueActions });
});

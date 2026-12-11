'use strict';
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRootReviewActions = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function create(deps) {
    const d = deps || {};
    const views = new WeakMap();
    const doc = d.document;
    const getState = () => d.state;
    const getAccess = () => d.getAccess && d.getAccess();
    const containerNow = () => doc && doc.getElementById('review-messages');
    const currentView = view => {
      const dashboardState = getState();
      return !!view && containerNow() === view.container
        && dashboardState._reviewRequestCounter === view.requestCounter
        && dashboardState.reviewingSessionId === view.sessionId
        && view.container.dataset.sessionId === view.sessionId
        && view.container.dataset.fetchId === view.fetchId
        && view.container.dataset.projectEntry === view.projectEntry
        && view.container._reviewCtx === view.ctx
        && view.access?.isCurrent?.(view.lease) === true
        && views.get(view.container) === view;
    };
    const captureView = container => {
      const old = views.get(container);
      if (old && currentView(old)) return old;
      old?.observer?.disconnect?.();
      const dashboardState = getState();
      const view = { container, requestCounter: dashboardState._reviewRequestCounter,
        sessionId: container.dataset.sessionId || '', fetchId: container.dataset.fetchId || '',
        projectEntry: container.dataset.projectEntry || '', ctx: container._reviewCtx };
      if (!view.sessionId || !view.fetchId || !view.ctx) return null;
      view.access = getAccess();
      view.lease = view.access && view.access.capture();
      if (!view.lease) return null;
      views.set(container, view);
      return view;
    };
    function operation(view, extra) {
      if (!view || !view.lease || !currentView(view)) return null;
      return Object.assign({ access: view.access, lease: view.lease, view }, extra || {});
    }
    function current(op) {
      return !!op && currentView(op.view) && op.access.isCurrent(op.lease) === true;
    }
    function currentLoad(op) {
      return current(op) && op.view.container.dataset.olderCursor === op.cursor
        && op.view.container._reviewTurnList?.includes(op.resident)
        && op.bar?.isConnected && op.view.container.contains(op.bar);
    }
    function currentElision(op) {
      return current(op) && op.row?.isConnected && op.view.container.contains(op.row)
        && String(op.row.dataset.turnId) === String(op.resident?.turnId)
        && op.row.dataset.entriesCursor === op.cursor
        && op.view.container._reviewTurnList?.includes(op.resident);
    }
    async function verify(op) {
      if (!current(op)) return false;
      const verified = await op.access.verifyCurrent(op.lease);
      return verified === true && current(op);
    }
    function ensureBar(container, sessionId, projectEntry) {
      const ownerView = captureView(container);
      if (!ownerView || !currentView(ownerView)) return null;
      let bar = container.querySelector(':scope > .review-load-older');
      if (bar) return bar;
      bar = doc.createElement('button');
      bar.type = 'button'; bar.className = 'review-load-older';
      bar.style.cssText = 'display:none;margin:8px auto 14px;padding:7px 14px;border:1px solid var(--border);background:var(--surface-2);color:var(--fg);border-radius:8px;font-size:12px;cursor:pointer;';
      bar.onclick = () => {
        if (!currentView(ownerView) || !bar.isConnected || !container.contains(bar)) return;
        d.loadOlder(ownerView.fetchId, ownerView.projectEntry);
      };
      container.insertBefore(bar, container.firstChild);
      const view = ownerView;
      if (typeof d.IntersectionObserver === 'function' && view) {
        let observer;
        observer = new d.IntersectionObserver(entries => {
          if (!currentView(view) || !bar.isConnected || !container.contains(bar)) return;
          for (const entry of entries) {
            if (entry.isIntersecting && container.dataset.hasMore === '1' && !bar.disabled && bar.style.display !== 'none') {
              d.loadOlder(view.fetchId, view.projectEntry); break;
            }
          }
        }, { root: container, threshold: 0 });
        observer.observe(bar);
        view.access.registerDisposer?.(view.lease, () => observer.disconnect());
        view.observer = observer;
      }
      return bar;
    }
    function updateBar(container, sessionId, projectEntry, page) {
      const view = captureView(container);
      if (!view || !currentView(view)) return;
      container.dataset.olderCursor = page?.olderCursor || '';
      container.dataset.hasMore = page?.hasOlder && page?.olderCursor ? '1' : '0';
      const bar = ensureBar(container, sessionId, projectEntry);
      if (!bar || !currentView(view) || !container.contains(bar)) return;
      if (container.dataset.hasMore !== '1') { bar.style.display = 'none'; return; }
      const oldest = container._reviewTurnList && container._reviewTurnList[0];
      const remaining = oldest && Number.isFinite(Number(oldest.ordinal)) ? Number(oldest.ordinal) : 0;
      bar.textContent = remaining > 0 ? `Load older turns (${remaining} remaining)` : 'Load older turns';
      bar.style.display = 'block';
    }
    function overflowOptions(container, resident, rec, element) {
      const view = captureView(container);
      const ownerOp = operation(view);
      const item = rec;
      const row = element;
      return {
        isCurrent: (record, element) => current(ownerOp) && record === item && element === row
          && row?.isConnected && container.contains(row)
          && container._reviewTurnList?.includes(resident),
        verifyCurrent: (record, element) => record === item && element === row && verify(ownerOp),
        hydrate: (text, record, el) => {
          if (!current(ownerOp) || record !== item || el !== row || !container._reviewTurnList?.includes(resident)) return false;
          const key = String(record?.stableKey || record?.id || '');
          const at = container._reviewTurnList.indexOf(resident);
          if (!key || at < 0) return false;
          const list = container._reviewTurnList;
          const owner = list[at];
          const next = Object.assign({}, owner, {
            prompt: owner.prompt && owner.prompt.stableKey === key ? Object.assign({}, owner.prompt, { text }) : owner.prompt,
            entries: (owner.entries || []).map(entry => (entry && (entry.stableKey === key || (entry.stableKeys || []).includes(key)) ? Object.assign({}, entry, { text }) : entry)),
          });
          const old = el.closest && el.closest('.prompt-turn, .conversation-compaction');
          if (!old || !current(ownerOp)) return false;
          container._reviewTurnList = list.map((candidate, index) => index === at ? next : candidate);
          const turn = d.MR.buildTurns([next], view.ctx)[0];
          const node = d.MR.createConversationTurn(turn, { ctx: view.ctx, sessionId: view.sessionId, expanded: old.classList.contains('expanded') });
          d.MR.attachTurnOverflowLoaders(node, turn, { forRecord: (entry, element) => overflowOptions(container, next, entry, element) });
          old.replaceWith(node);
          // The re-minted turn drops its inner disclosure state; restore it.
          if (typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.apply(node, view.sessionId);
          return true;
        },
      };
    }
    function overflowOptionsForRow(container, record, element) {
      const view = views.get(container);
      const card = element?.closest?.('.prompt-turn, .conversation-compaction');
      const turnId = card?.dataset?.turnId;
      const resident = turnId && container._reviewTurnList?.find(item => String(item.turnId) === String(turnId));
      if (!view || !currentView(view) || !resident || !record || !element) {
        return { isCurrent: () => false, verifyCurrent: async () => false, hydrate: () => false };
      }
      return overflowOptions(container, resident, record, element);
    }
    function mountTurns(container, records, ctx, prepend) {
      let view = views.get(container);
      if (!prepend) {
        container._reviewCtx = ctx;
        view = captureView(container);
      }
      if (!view || !currentView(view)) return [];
      const sessionId = view.sessionId;
      const list = container._reviewTurnList || (container._reviewTurnList = []);
      const seen = new Set(list.map(rec => String(rec.turnId)));
      const fresh = records.filter(rec => rec && !seen.has(String(rec.turnId)));
      if (!fresh.length) return [];
      const renderCtx = prepend ? Object.assign({}, view.ctx, { latestTurnId: '' }) : ctx;
      container._reviewTurnList = prepend ? fresh.concat(list) : list.concat(fresh);
      const residentByTurnId = new Map();
      for (const resident of fresh) {
        const key = String(resident.turnId);
        if (!residentByTurnId.has(key)) residentByTurnId.set(key, resident);
      }
      const fragment = doc.createDocumentFragment();
      for (const turn of d.MR.buildTurns(fresh, renderCtx)) {
        const node = d.MR.createConversationTurn(turn, { ctx: renderCtx, sessionId });
        const resident = residentByTurnId.get(String(turn.turnId));
        d.MR.attachTurnOverflowLoaders(node, turn, { forRecord: (record, element) => overflowOptions(container, resident, record, element) });
        fragment.appendChild(node);
        if (typeof d.markSeen === 'function') d.markSeen(sessionId, turn);
      }
      const bar = container.querySelector(':scope > .review-load-older');
      if (prepend && bar) bar.after(fragment); else container.appendChild(fragment);
      // A Review mount re-creates transcript DOM, so re-apply the disclosure store
      // and bind the delegated toggle for every kind. The pane's session id is view.sessionId —
      // the same value currentView() pins to dashboardState.reviewingSessionId.
      if (typeof DisclosureState !== 'undefined' && DisclosureState) {
        DisclosureState.apply(container, sessionId);
        DisclosureState.bind(container, () => sessionId);
      }
      d.window?.MR?.probeImageAttachments?.(container);
      d.linkDocuments(container, sessionId);
      return fresh;
    }
    async function expandElided(container, detail) {
      const row = detail.row || null;
      const view = captureView(container);
      const rec = (container._reviewTurnList || []).find(r => String(r.turnId) === String(detail.turnId));
      const op = operation(view, { row, resident: rec, cursor: detail.entriesCursor });
      if (!op || !rec || !detail.entriesCursor || !row || !currentElision(op)) return;
      try {
        const url = d.messagesUrl(view.fetchId, view.projectEntry, { entries: detail.entriesCursor });
        if (!await verify(op) || !currentElision(op)) return;
        const body = await d.reliableJsonFetch(url, { timeoutMs: 30000 });
        if (!await verify(op) || !currentElision(op)) return;
        if (!Array.isArray(body?.entries)) throw new Error('entries response carried no entries');
        const merged = []; let i = 0; let j = 0;
        while (i < body.entries.length || j < rec.entries.length) {
          if (j >= rec.entries.length || (i < body.entries.length && Number(body.entries[i].createdAtMs) <= Number(rec.entries[j].createdAtMs))) merged.push(body.entries[i++]);
          else merged.push(rec.entries[j++]);
        }
        const next = Object.assign({}, rec, { entries: merged }); delete next.elided;
        container._reviewTurnList = container._reviewTurnList.map(r => r === rec ? next : r);
        const old = row.closest('.prompt-turn, .conversation-compaction');
        const turn = d.MR.buildTurns([next], view.ctx)[0];
        const node = d.MR.createConversationTurn(turn, { ctx: view.ctx, sessionId: view.sessionId, expanded: !!(old && old.classList.contains('expanded')) });
        d.MR.attachTurnOverflowLoaders(node, turn, { forRecord: (entry, element) => overflowOptions(container, next, entry, element) });
        if (old && current(op)) old.replaceWith(node);
        if (old && typeof DisclosureState !== 'undefined' && DisclosureState) DisclosureState.apply(node, view.sessionId);
        d.markSeen?.(view.sessionId, turn);
        d.window?.MR?.probeImageAttachments?.(container); d.linkDocuments(container, view.sessionId);
      } catch (e) {
        if (!currentElision(op)) return;
        d.console?.error?.('[review] expand elided error:', e.message || e);
        if (row && container.contains(row)) { row.disabled = false; row.textContent = 'Could not load entries. Retry'; }
      }
    }
    async function loadOlder(sessionId, projectEntry) {
      const container = containerNow();
      if (!container || container.dataset.hasMore !== '1') return;
      const view = captureView(container);
      if (!view || sessionId !== view.fetchId || projectEntry !== view.projectEntry) return;
      const bar = ensureBar(container, sessionId, projectEntry);
      if (!bar) return;
      const cursor = container.dataset.olderCursor || '';
      const oldest = container._reviewTurnList && container._reviewTurnList[0];
      const op = operation(view, { bar, cursor, resident: oldest });
      if (!op || !cursor || bar.disabled || !currentLoad(op)) return;
      bar.disabled = true; bar.textContent = 'Loading older turns...';
      try {
        if (!await verify(op) || !currentLoad(op)) return;
        const raw = await d.reliableJsonFetch(d.messagesUrl(view.fetchId, view.projectEntry, {
          before: cursor, resident: oldest && Number.isInteger(oldest.ordinal) ? oldest.ordinal : undefined,
        }), { timeoutMs: 30000 });
        if (!await verify(op) || !currentLoad(op)) return;
        if (raw.error) throw new Error(raw.error);
        const page = d.normalizePage(raw);
        if (page.turns.length) {
          const height = container.scrollHeight; const top = container.scrollTop;
          mountTurns(container, page.turns, view.ctx, true);
          if (!current(op)) return;
          d.toggleToolMsgs(); d.reviewPromptNavReset();
          const behavior = container.style.scrollBehavior; container.style.scrollBehavior = 'auto';
          container.scrollTop = top + (container.scrollHeight - height); container.style.scrollBehavior = behavior;
        }
        if (!current(op)) return;
        updateBar(container, view.fetchId, view.projectEntry, page);
      } catch (e) {
        if (!currentLoad(op)) return;
        if (e.status === 409) {
          if (!await verify(op) || !currentLoad(op)) return;
          d.reviewSession(view.sessionId, view.projectEntry, doc.getElementById('review-title')?.textContent || '', d.findRecentSession(view.sessionId), { background: true });
          return;
        }
        d.console?.error?.('[review] load older error:', e.message || e);
        const errorSlot = doc.createElement('div'); errorSlot.className = 'review-load-older-error'; bar.replaceWith(errorSlot);
        d.renderPaneError(errorSlot, { title: 'Could not load older messages', detail: e.message || 'The request failed.',
          onRetry: async () => {
            if (!current(op) || !errorSlot.isConnected || !container.contains(errorSlot)) return;
            errorSlot.remove();
            const replacement = ensureBar(container, view.fetchId, view.projectEntry);
            if (!current(op) || !container.contains(replacement)) return;
            await loadOlder(view.fetchId, view.projectEntry);
          } });
      } finally {
        if (current(op) && views.get(container) === view && container.contains(bar)) bar.disabled = false;
      }
    }
    return { ensureBar, updateBar, overflowOptions, overflowOptionsForRow, mountTurns, expandElided, loadOlder };
  }
  return { create };
});

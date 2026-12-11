/* Read-only native child transcript viewer shared by desktop and phone shells. */
(function installNativeSubagentReview() {
  'use strict';

  // The reader is forward-only over a pinned snapshot, so the viewer reads to the end itself
  // instead of paging. A page covers a slice of transcript; real worker transcripts can be
  // tens of MB, so 200 pages reaches the end of all of them.
  const MAX_AUTO_PAGES = 200;
  // Re-rendering the whole log per page is O(pages^2); paint the first page, then every N pages,
  // and the final state.
  const PAINT_EVERY_PAGES = 10;
  const REQUEST_TIMEOUT_MS = 5000;
  const desktopHost = document.getElementById('native-subagent-review-pane');
  const mobileHost = document.getElementById('native-subagent-review');
  const host = desktopHost || mobileHost;
  const desktop = !!desktopHost;
  if (!host) return;
  const state = {
    generation: 0, controller: null, cursor: '', nextCursor: null, pending: false, error: null,
    requestPage: null, onOpenLead: null, lease: null, verifyLease: null, tabId: '',
    // 'native' is the original child route; 'worker' is a routed worker's own provider
    // transcript (/api/sessions/<worker>/worker-transcript/messages) and owns the worker copy.
    source: 'native', parentId: '',
    // Every loaded message in page order, re-rendered whole on each page arrival.
    records: [], pagesLoaded: 0, skipped: 0, turnOpen: new Map(), userScrolled: false,
    capped: false, pageState: null, scrollSettleResolvers: null,
  };
  const registeredLeaseDisposers = new WeakMap();
  const tabs = new Map();
  const navigation = new Map();
  let desktopOptions = null;
  let currentLeadId = '';

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const safeErrorText = (error) => {
    const status = Number(error?.status);
    // The hub's forwarder answers a body code too, so the body is consulted when the
    // error object itself carries none (the phone's api() names the parsed JSON `payload`/`body`).
    const code = String(error?.code || error?.body?.code || '');
    // The worker copy names the worker, never "child". Raw server text is never shown.
    const worker = state.source === 'worker';
    if (status === 409 || code === 'cursor_expired') return 'This transcript snapshot expired. Refresh to start a new snapshot.';
    if (status === 404 || code === 'child_not_found') return worker ? 'No transcript is recorded for this worker.' : 'This child transcript is no longer available.';
    // A box-owned lead whose box is unreachable names the machine rather than the
    // generic 503 copy — the box, not this hub, owns the transcript.
    if (code === 'machine_unreachable') return `${error?.body?.machineName || 'The machine that owns this session'} is unreachable. Retry when ready.`;
    if (status === 503 || code === 'review_unavailable') return worker ? "This worker's transcript is currently unavailable. Retry when ready." : 'This child transcript is currently unavailable. Retry when ready.';
    if (code === 'source_missing') return 'This child transcript is no longer available.';
    if (code === 'private_scope_changed' || code.startsWith('owner_')) return 'Private access changed. Close this viewer and verify access before trying again.';
    return 'Could not load this transcript. Retry when ready.';
  };
  function makeShell() {
    host.replaceChildren();
    if (!desktop) host.classList.add('ctm-esc-overlay');
    const panel = el('section', 'native-review-panel');
    panel.setAttribute('aria-labelledby', 'native-subagent-review-title');
    const header = el('header', 'native-review-header');
    const title = el('h2', '', 'Child transcript');
    title.id = 'native-subagent-review-title';
    const subtitle = el('div', 'native-review-subtitle');
    const close = el('button', 'native-review-close', 'Close');
    close.type = 'button'; close.dataset.reviewClose = 'true';
    header.append(title, subtitle, close);
    const status = el('div', 'native-review-status');
    status.setAttribute('aria-live', 'polite');
    const content = el('div', 'native-review-content detail-messages');
    // The user owns the scroll position. Any scroll of the content (wheel, drag, keys)
    // stops the viewer from snapping to the bottom when the last page lands.
    // Input events, not 'scroll': re-renders and the final snap scroll programmatically too.
    for (const type of ['wheel', 'touchmove', 'keydown', 'pointerdown']) {
      content.addEventListener(type, () => { state.userScrolled = true; }, { passive: true });
    }
    const footer = el('footer', 'native-review-footer');
    // Refresh plus ONE status line. Previous / Next / the page ordinal are gone: the viewer
    // reads every page forward itself and renders a conversation log.
    const footnote = el('div', 'native-review-footnote');
    const refresh = el('button', '', 'Refresh'); refresh.type = 'button'; refresh.dataset.reviewRefresh = 'true';
    footer.append(footnote, refresh);
    panel.append(header, status, content, footer);
    host.append(panel);
    return { panel, title, subtitle, close, status, content, footnote, refresh };
  }
  let ui = makeShell();

  // open() and refresh() start a fresh snapshot; a chained page never resets what is shown.
  function clearView() {
    state.records = []; state.pagesLoaded = 0; state.skipped = 0;
    state.cursor = ''; state.nextCursor = null; state.capped = false;
    state.turnOpen = new Map(); state.userScrolled = false;
    state.error = null; state.pageState = null; state.paintedPages = -1;
    ui.content.replaceChildren();
  }
  function appendSanitizedTurnHtml(parent, html) {
    const clean = window.DOMPurify.sanitize(html, {
      FORBID_TAGS: ['form', 'input', 'select', 'option', 'optgroup', 'textarea', 'fieldset', 'legend', 'label', 'output', 'datalist'],
      FORBID_ATTR: ['action', 'method', 'form', 'formaction', 'formenctype', 'formmethod', 'formnovalidate', 'formtarget', 'contenteditable', 'autofocus'],
    });
    const template = document.createElement('template');
    template.innerHTML = clean;
    for (const node of template.content.querySelectorAll('form, input, select, option, optgroup, textarea, fieldset, legend, label, output, datalist')) node.remove();
    const forbiddenAttrs = new Set(['action', 'method', 'form', 'formaction', 'formenctype', 'formmethod', 'formnovalidate', 'formtarget', 'contenteditable', 'autofocus']);
    for (const node of template.content.querySelectorAll('*')) {
      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || forbiddenAttrs.has(name)) node.removeAttribute(attr.name);
      }
    }
    for (const anchor of template.content.querySelectorAll('a')) {
      anchor.removeAttribute('href'); anchor.setAttribute('aria-disabled', 'true');
    }
    // `.prompt-turn-header` is a div role=button, never a <button>, so the turn headers survive
    // this pruning; only the old Review-row disclosure buttons are matched here.
    for (const button of template.content.querySelectorAll('button')) {
      if (!button.matches('.msg-expand, .msg-raw-btn')) { button.remove(); continue; }
      else if (button.matches('.msg-raw-btn')) button.setAttribute('aria-expanded', 'false');
      else button.setAttribute('aria-expanded', String(!button.previousElementSibling?.classList.contains('collapsed')));
    }
    for (const header of template.content.querySelectorAll('.thought-group-header')) {
      header.setAttribute('role', 'button'); header.setAttribute('tabindex', '0');
      header.setAttribute('aria-expanded', String(header.parentElement?.classList.contains('expanded') || false));
    }
    for (const target of template.content.querySelectorAll('.review-msg.tool-card, .thinking-block:not(.encrypted), .context-note, .skill-body, .local-cmd, .summary .msg-header, .diff-header')) {
      target.setAttribute('role', 'button'); target.setAttribute('tabindex', '0');
      const root = target.matches('.summary .msg-header, .diff-header') ? target.parentElement : target;
      target.setAttribute('aria-expanded', String(target.matches('.diff-header')
        ? !root?.classList.contains('collapsed') : Boolean(root?.classList.contains('expanded'))));
    }
    parent.append(template.content);
  }
  // The provider labelling MR's turn markup expects on non-prompt rows, kept from the Review-row
  // pipeline this replaced.
  function preparedRecords() {
    const provider = state.child?.provider;
    const agentLabel = provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude' : '';
    return state.records.map((message) => ({
      ...message,
      ...(agentLabel && message.role !== 'user' ? { agentLabel, roleLabel: agentLabel } : {}),
      metadata: { ...(message.metadata || {}), ...(provider ? { provider } : {}) },
    }));
  }
  // The last turn is open, and a turn the user toggled keeps that state across re-renders.
  function applyTurnExpansion() {
    const turns = Array.from(ui.content.querySelectorAll('section.prompt-turn'));
    const last = turns.length - 1;
    turns.forEach((turn, index) => {
      const expanded = state.turnOpen.has(String(turn.dataset.turnKey || ''))
        ? state.turnOpen.get(String(turn.dataset.turnKey || '')) === true
        : index === last;
      turn.classList.toggle('expanded', expanded);
      turn.querySelector(':scope > .prompt-turn-header')?.setAttribute('aria-expanded', String(expanded));
    });
  }
  // The conversation log the phone's Conversation view renders — MR.buildTurns -> the row-form
  // MR.renderReviewTurn — through the same DOMPurify hardening as before.
  function renderConversation() {
    // A chained page re-renders the whole log; keep the reader where they scrolled to.
    const scrollTop = ui.content.scrollTop;
    ui.content.replaceChildren();
    try { renderTurns(); } finally { ui.content.scrollTop = scrollTop; }
  }
  function renderTurns() {
    if (!state.records.length) return;
    if (!window.MR || typeof window.MR.buildTurns !== 'function' || typeof window.MR.renderReviewTurn !== 'function'
      || !window.DOMPurify || typeof window.DOMPurify.sanitize !== 'function') {
      ui.status.textContent = 'Secure transcript rendering is unavailable. Reload before retrying.';
      return;
    }
    const sessionId = String(state.child?.id || state.child?.key || '');
    const html = window.MR.buildTurns(preparedRecords(), { sessionId })
      .map((turn) => window.MR.renderReviewTurn(turn)).join('');
    appendSanitizedTurnHtml(ui.content, html);
    applyTurnExpansion();
    // The subagent transcript re-mounts its DOM on every page, so re-apply the
    // disclosure store and bind the delegated toggle. The session it renders is state.child's id.
    if (typeof DisclosureState !== 'undefined' && DisclosureState) {
      DisclosureState.apply(ui.content, sessionId);
      DisclosureState.bind(ui.content, () => sessionId);
    }
  }
  function coverageCount(coverage) {
    return (Number(coverage?.skippedRecords) || 0) + (Number(coverage?.malformedRecords) || 0);
  }
  // One footer line. The count clause is omitted at zero; the cap clause only when capped.
  function footnoteText() {
    let text = 'Read only · tool activity hidden';
    if (state.skipped > 0) text += ` · ${state.skipped} transcript records not shown`;
    if (state.capped) text += ` · Showing the first ${MAX_AUTO_PAGES} pages`;
    return text;
  }
  // Turn cards carry a height ESTIMATE (content-visibility:auto) until they render, so scrollHeight
  // grows for a few frames after the first snap: re-snap until the bottom has held for three
  // consecutive frames (bounded), the same settle stream-view.js uses for its jump-to-card.
  async function scrollToBottom() {
    const generation = state.generation;
    let stable = 0;
    for (let attempt = 0; attempt < 24 && stable < 3; attempt += 1) {
      if (!ui || state.userScrolled || generation !== state.generation) return;
      const content = ui.content;
      const gap = content.scrollHeight - content.clientHeight - content.scrollTop;
      if (attempt > 0 && gap <= 2) stable += 1;
      else { stable = 0; content.scrollTop = content.scrollHeight; }
      if (typeof requestAnimationFrame !== 'function') return;
      // One pending settle frame per reader state. Every loop
      // suspended on it is released by the single callback, so a newer loop's request can never
      // strand an older loop's promise.
      await new Promise(resolve => {
        const resolvers = state.scrollSettleResolvers || (state.scrollSettleResolvers = []);
        resolvers.push(resolve);
        requestOwnerFrame(state, 'scrollSettleRaf', function settleReviewScroll() {
          const pending = state.scrollSettleResolvers;
          state.scrollSettleResolvers = null;
          if (pending) for (const release of pending) release();
        });
      });
    }
  }
  function render() {
    if (!ui) return;
    const child = state.child || {};
    // The worker route carries no label of its own, so a worker tab shows the label its own
    // sidebar row registered before the reader's id fallback; a native child keeps the reader's.
    const localLabel = String(state.child?.label || '');
    const label = (state.source === 'worker' ? localLabel : '') || child.label || localLabel || child.kind || child.id || 'Child transcript';
    ui.title.textContent = label;
    const provider = child.provider === 'codex' ? 'Codex' : child.provider === 'claude' ? 'Claude' : '';
    const details = [provider, child.model, child.status].filter(Boolean);
    ui.subtitle.replaceChildren(el('span', '', `${details.join(' · ')} · Read only`));
    if (state.leadLabel) {
      ui.subtitle.append(el('span', '', ' · '));
      const parent = el('button', 'native-review-parent', `Parent: ${state.leadLabel}`);
      parent.type = 'button'; parent.dataset.reviewParent = 'true'; ui.subtitle.append(parent);
    }
    ui.close.disabled = false;
    ui.refresh.disabled = state.pending;
    ui.footnote.textContent = footnoteText();
    if (state.pending) ui.status.textContent = 'Loading transcript…';
    else if (state.error) {
      ui.status.replaceChildren(el('span', 'native-review-error', state.error.message));
      if (state.error.refreshRequired) ui.status.append(el('span', 'native-review-error-hint', ' Use Refresh to start over.'));
      else {
        const retry = el('button', '', 'Retry'); retry.type = 'button'; retry.dataset.reviewRetry = 'true'; ui.status.append(retry);
      }
    } else if (state.pageState === 'source_missing') ui.status.textContent = 'Source missing';
    else if (state.pageState === 'empty') ui.status.textContent = 'Transcript is empty';
    else ui.status.textContent = '';
    const n = state.pagesLoaded;
    const settled = !state.pending && (!state.nextCursor || state.capped || state.error);
    if (n !== state.paintedPages && (n === 1 || n % PAINT_EVERY_PAGES === 0 || settled)) {
      state.paintedPages = n;
      renderConversation();
      if (state.pageState === 'empty') ui.content.append(el('p', 'native-review-empty', 'This child has no transcript messages.'));
      if (state.pageState === 'source_missing') ui.content.append(el('p', 'native-review-empty', 'The source transcript is unavailable.'));
    }
  }
  function isCurrent(generation) {
    return generation === state.generation && !host.hidden && (desktop ? host.classList.contains('active') : host.open);
  }
  // A reader page may omit or null a field the tab already knows (the worker route sends no label
  // of its own); a nullish server value never erases the tab's own identity.
  function mergeChild(current, incoming) {
    const next = { ...(current || {}) };
    for (const [key, value] of Object.entries(incoming || {})) {
      if (value !== null && value !== undefined) next[key] = value;
    }
    return next;
  }
  // ONE page request at the current cursor. Success appends to state.records, keeps the
  // turns already shown and immediately chains the next page; failure keeps them too, parks the
  // error + Retry and leaves state.cursor on the FAILED cursor so Retry (and nothing else)
  // re-requests exactly that page. The lease/abort/generation discipline is unchanged.
  async function loadPage() {
    if (state.pending || typeof state.requestPage !== 'function') return;
    const generation = ++state.generation;
    state.controller?.abort();
    const controller = new AbortController();
    state.controller = controller;
    const requestPage = state.requestPage;
    const lease = state.lease;
    const verifyLease = state.verifyLease;
    const verify = async () => {
      if (!lease || !verifyLease) return true;
      try { return await verifyLease(lease) === true; } catch { return false; }
    };
    const cursor = state.cursor;
    state.error = null;
    state.pending = true; render();
    let timer;
    let onAbort;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error('request timeout'), { code: 'timeout' }));
        controller.abort();
      }, REQUEST_TIMEOUT_MS);
    });
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(Object.assign(new Error('request canceled'), { code: 'aborted' }));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });
    let failed = false;
    try {
      const work = (async () => {
        if (!(await verify()) || controller.signal.aborted || !isCurrent(generation)) throw Object.assign(new Error('access changed'), { code: 'private_scope_changed' });
        const result = await requestPage({ cursor, signal: controller.signal });
        if (!(await verify()) || controller.signal.aborted || !isCurrent(generation)) throw Object.assign(new Error('access changed'), { code: 'private_scope_changed' });
        return result;
      })();
      const page = await Promise.race([work, deadline, aborted]);
      if (!isCurrent(generation)) return;
      const messages = Array.isArray(page.messages) ? page.messages : [];
      state.records = state.records.concat(messages);
      state.pagesLoaded += 1;
      state.skipped += coverageCount(page.coverage);
      state.nextCursor = page.nextCursor || null;
      state.cursor = state.nextCursor || '';
      state.pageState = page.state || null;
      // The cap clause is part of this render, so the footnote never needs a second pass.
      state.capped = Boolean(state.nextCursor) && state.pagesLoaded >= MAX_AUTO_PAGES;
      state.child = mergeChild(state.child, page.child);
      state.error = null;
    } catch (error) {
      if (!isCurrent(generation)) return;
      failed = true;
      const refreshRequired = Number(error?.status) === 409 || error?.code === 'cursor_expired';
      state.error = { message: safeErrorText(error), refreshRequired };
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      if (generation === state.generation) { state.pending = false; state.controller = null; render(); }
    }
    if (failed || generation !== state.generation) return;
    if (state.nextCursor && state.pagesLoaded < MAX_AUTO_PAGES) { void loadPage(); return; }
    void scrollToBottom();
  }
  function close() {
    state.generation += 1;
    state.controller?.abort(); state.controller = null;
    // Retired the cursor/back/ordinal restore: a reopen starts at cursor '' and reads forward.
    // What is left of a tab's desktop navigation entry is which lease it was rendered under.
    if (desktop && state.tabId && tabs.has(state.tabId)) navigation.set(state.tabId, { lease: state.lease });
    try { if (!desktop && host.open) host.close(); } catch { /* expected: shell may already have detached */ }
    host.hidden = true;
    if (desktop) window.setPaneVisible(host, false);
    state.child = null; state.cursor = ''; state.nextCursor = null; state.pageState = null;
    state.records = []; state.pagesLoaded = 0; state.skipped = 0; state.capped = false;
    state.turnOpen = new Map(); state.userScrolled = false;
    state.pending = false; state.error = null;
    state.requestPage = null; state.onOpenLead = null; state.lease = null; state.verifyLease = null;
    state.leadLabel = ''; currentLeadId = ''; state.tabId = '';
    state.source = 'native'; state.parentId = '';
    ui.content.replaceChildren(); ui.status.replaceChildren(); ui.subtitle.replaceChildren(); ui.footnote.textContent = ''; ui.title.textContent = 'Child transcript';
    const trigger = state._restoreTrigger;
    state._restoreTrigger = null;
    if (trigger?.isConnected) trigger.focus();
  }
  function open(options) {
    close();
    const opts = options || {};
    if (!opts.leadId || !opts.key || typeof opts.requestPage !== 'function') return false;
    state.generation += 1;
    state.tabId = String(opts.tabId || '');
    state.source = opts.source === 'worker' ? 'worker' : 'native';
    state.parentId = String(opts.parentId || '');
    state.lease = opts.lease || null; state.verifyLease = opts.verifyLease || null;
    state.requestPage = opts.requestPage; state.onOpenLead = opts.onOpenLead || null;
    state.child = opts.child || {}; currentLeadId = String(opts.leadId);
    state.leadLabel = opts.leadLabel || opts.leadId;
    state._restoreTrigger = opts.trigger || document.activeElement;
    if (state.lease && typeof opts.registerDisposer === 'function' && !registeredLeaseDisposers.has(state.lease)) {
      const lease = state.lease;
      const disposer = () => { if (desktop) retireLease(lease); else if (state.lease === lease) close(); };
      const registered = opts.registerDisposer(lease, disposer);
      if (registered === false) { if (desktop) retireLease(lease); else close(); return false; }
      registeredLeaseDisposers.set(lease, disposer);
    }
    host.hidden = false;
    if (desktop) window.setPaneVisible(host, true);
    else { try { host.showModal(); } catch { host.setAttribute('open', ''); } }
    ui = makeShell();
    // A fresh snapshot starts at cursor '' with no turns held over.
    clearView();
    render(); ui.close.focus();
    void loadPage();
    return true;
  }
  function refresh() {
    state.controller?.abort(); state.generation += 1; state.pending = false;
    clearView();
    void loadPage();
  }
  function endpointFor(leadId, key, cursor) {
    const path = `/api/sessions/${encodeURIComponent(leadId)}/native-subagents/${encodeURIComponent(key)}/messages`;
    return cursor ? `${path}?cursor=${encodeURIComponent(cursor)}` : path;
  }
  // A routed worker's own provider transcript, keyed by the worker id only (the server
  // resolves the provider from worker_sessions.agent -- never auto-detected from the client).
  function workerEndpoint(workerId, cursor) {
    const path = `/api/sessions/${encodeURIComponent(workerId)}/worker-transcript/messages`;
    return cursor ? `${path}?cursor=${encodeURIComponent(cursor)}` : path;
  }
  function rowChild(row, key) {
    return {
      id: String(key.split(':').pop() || ''), key,
      label: String(row.dataset.nativeLabel || ''), kind: String(row.dataset.nativeKind || ''),
      provider: row.dataset.agent === 'codex' ? 'codex' : row.dataset.agent === 'claude' ? 'claude' : '',
      model: String(row.dataset.nativeModel || ''), status: String(row.dataset.nativeStatus || ''),
    };
  }
  function nativeTabId(leadId, key) {
    return `native-review:${encodeURIComponent(leadId)}:${encodeURIComponent(key)}`;
  }
  function claimDesktopNavigation(leadId, key, access, lease) {
    const app = window._ctmState;
    if (!desktop || !app || access !== desktopOptions?.getAccess?.() || !lease
      || access.capture() !== lease || access.isCurrent(lease) !== true) return false;
    app._sessionHashRetryOwner?.cancel?.();
    if (app._pendingHashActivationTimer) clearTimeout(app._pendingHashActivationTimer);
    app._pendingHashActivationTimer = null;
    app.pendingHashSession = null; app.pendingHashType = null;
    if (typeof window._ctmWriteSessionHash === 'function') {
      window._ctmWriteSessionHash(leadId);
      history.replaceState(null, '', location.pathname + location.search + location.hash + '&native=' + encodeURIComponent(key));
    }
    return access === desktopOptions?.getAccess?.() && access.capture() === lease && access.isCurrent(lease) === true;
  }
  function hasTab(id) { return tabs.has(String(id || '')); }
  function tabInfo(id) { return tabs.get(String(id || '')) || null; }
  function tabIds() { return Array.from(tabs.keys()); }
  function isSelected(leadId, key) { const selected = tabInfo(state.tabId); return !!selected && selected.leadId === String(leadId || '') && selected.key === String(key || ''); }
  function reconcileForSessionList(serverIds, preservedIds, restoring) {
    if (!restoring) {
      tabIds().forEach((id) => {
        const tab = tabInfo(id);
        if (!serverIds.has(tab.leadId) && !preservedIds.has(tab.leadId)) removeTab(id);
      });
    }
    return tabIds();
  }
  function isPanelId(id, panelIds) { return (panelIds || []).includes(id) || hasTab(id); }
  function tabLabel(id) { const tab = tabInfo(id); return tab ? tab.child.label || tab.child.kind || tab.child.id || 'Child transcript' : ''; }
  function tabUnit(id, active) {
    const tab = tabInfo(id);
    if (!tab) return null;
    const label = tabLabel(id);
    return {
      key: tab.id, id: tab.id, type: 'native-review', title: label, label,
      provider: tab.child.provider || '', active: active === true,
      structuralHash: `${tab.id}:${label}:${tab.child.provider || ''}:${tab.child.model || ''}`,
      visualHash: active === true ? 'active' : 'inactive',
    };
  }
  function createTabNode(unit) {
    const tab = el('div', 'tab native-review-tab');
    tab.dataset.sessionId = unit.id;
    tab.setAttribute('role', 'tab'); tab.setAttribute('tabindex', '0');
    window._patchStreamChromeTabVisual(tab, unit);
    const icon = el('span', 'tab-icon', unit.provider === 'codex' ? '◈' : '✳');
    const label = el('span', 'tab-label', unit.label);
    const closeButton = el('button', 'close-tab', '×');
    closeButton.type = 'button'; closeButton.setAttribute('aria-label', `Close ${unit.label} transcript`);
    closeButton.addEventListener('click', (event) => {
      event.stopPropagation(); desktopOptions?.closeTab?.(unit.id);
    });
    tab.append(icon, label, closeButton);
    tab.addEventListener('click', () => desktopOptions?.activateTab?.(unit.id));
    tab.addEventListener('keydown', (event) => {
      if (event.target !== tab || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault(); desktopOptions?.activateTab?.(unit.id);
    });
    return tab;
  }
  function tabNodeFor(id, active) { const unit = tabUnit(id, active); return unit ? createTabNode(unit) : null; }
  function insertLegacyTab(id, active, container, before) {
    const tab = tabNodeFor(id, active);
    if (!tab) return false;
    container.insertBefore(tab, before);
    return true;
  }
  function desktopOpenOptions(tab) {
    const options = desktopOptions;
    const access = options?.getAccess?.();
    const lease = tab?.lease;
    if (!access || !lease || access.isCurrent(lease) !== true || access.capture() !== lease) return null;
    const leadId = tab.leadId, key = tab.key;
    const worker = tab.source === 'worker';
    const parentId = worker ? String(tab.parentId || '') : '';
    const legacyToken = String(options.getState?.()?.token || '');
    const isCapturedAccessCurrent = () => access === options.getAccess?.()
      && access.capture() === lease && access.isCurrent(lease) === true;
    const verifyLease = async (captured) => {
      if (access !== options.getAccess?.() || captured !== lease || access.isCurrent(captured) !== true) return false;
      const verified = await access.verifyCurrent(captured) === true;
      return verified && access === options.getAccess?.() && access.capture() === lease && access.isCurrent(lease) === true;
    };
    return {
      tabId: tab.id, leadId, key, child: tab.child, source: worker ? 'worker' : 'native', parentId,
      // "Parent: <lead>" names the worker's lead (parentId), never the worker itself.
      leadLabel: worker
        ? (options.activeSessionDisplayLabel?.(options.getState?.()?.sessions?.get(parentId), parentId) || 'lead')
        : options.activeSessionDisplayLabel?.(options.getState?.()?.sessions?.get(leadId), leadId),
      trigger: tab.trigger?.isConnected ? tab.trigger : document.activeElement,
      lease, verifyLease,
      registerDisposer: (captured, dispose) => access.registerDisposer(captured, dispose),
      onOpenLead: (id) => options.sessionItemClick?.(id),
      requestPage: async ({ cursor, signal }) => {
        if (signal.aborted || !isCapturedAccessCurrent()) {
          throw Object.assign(new Error('access changed'), { code: 'private_scope_changed' });
        }
        const headers = new Headers();
        if (legacyToken) headers.set('Authorization', `Bearer ${legacyToken}`);
        const path = worker ? workerEndpoint(leadId, cursor) : endpointFor(leadId, key, cursor);
        const response = await window.fetch(path, { method: 'GET', headers, signal });
        if (!response.ok) {
          // Keep the refusal body (a JSON content type is the only case that can carry
          // one; anything else — an HTML error page, an empty 503 — degrades to a null body).
          let body = null;
          if (String(response.headers?.get?.('content-type') || '').toLowerCase().includes('json')) {
            try { body = await response.json(); } catch { body = null; }
          }
          throw Object.assign(new Error('native transcript request failed'), { status: response.status, code: response.status === 409 ? 'cursor_expired' : (body?.code || 'native_review_http_error'), body });
        }
        const page = await response.json();
        if (signal.aborted || !isCapturedAccessCurrent()) {
          throw Object.assign(new Error('access changed'), { code: 'private_scope_changed' });
        }
        return page;
      },
    };
  }
  function selectTab(id) {
    const tab = tabInfo(id);
    if (!desktop || !tab) return false;
    if (!claimDesktopNavigation(tab.leadId, tab.key, desktopOptions?.getAccess?.(), tab.lease)) { retireLease(tab.lease); return false; }
    if (state.tabId === tab.id && state.lease === tab.lease && isCurrent(state.generation)) return true;
    const opts = desktopOpenOptions(tab);
    if (!opts) { retireLease(tab.lease); return false; }
    return open(opts);
  }
  function registerTab(row) {
    const leadId = String(row?.dataset?.nativeReviewLead || '');
    const key = String(row?.dataset?.nativeReviewKey || '');
    const access = desktopOptions?.getAccess?.();
    const lease = access?.capture?.();
    if (!leadId || !key || !access || !lease || access.isCurrent(lease) !== true) return false;
    const id = nativeTabId(leadId, key);
    const wasNew = !tabs.has(id);
    const previous = tabs.get(id);
    if (!claimDesktopNavigation(leadId, key, access, lease)) return false;
    if (previous?.lease !== lease) navigation.delete(id);
    tabs.set(id, { id, leadId, key, child: rowChild(row, key), trigger: row, lease });
    if (wasNew) desktopOptions?.registerTab?.(id);
    desktopOptions?.activateTab?.(id);
    return true;
  }
  // The review tab takes the worker ROW's index in tabOrder and the worker id goes away --
  // one tab per worker, never the blank xterm tab this change retires. Appends when the id is absent.
  function placeReviewTab(workerId, tabId) {
    const app = desktopOptions?.getState?.();
    const order = Array.isArray(app?.tabOrder) ? app.tabOrder : null;
    if (!order) return;
    const at = order.indexOf(workerId);
    const rest = order.filter((id) => id !== workerId && id !== tabId);
    const index = at >= 0 ? order.slice(0, at).filter((id) => id !== tabId).length : rest.length;
    rest.splice(Math.min(index, rest.length), 0, tabId);
    app.tabOrder = rest;
    window.renderTabs?.(true);
  }
  // routeActivation (activateTab's first step) asks this first. An EXITED routed worker (the server's own meta predicate,
  // never a client `_exited` guess) opens the read-only transcript tab instead of an empty xterm; a
  // live worker, a non-worker row and an unknown id return false with no side effects.
  function openWorker(sessionId) {
    if (!desktop) return false;
    const options = desktopOptions;
    const workerId = String(sessionId || '');
    const app = options?.getState?.();
    const session = app?.sessions?.get?.(workerId);
    const meta = session?.meta || {};
    const role = String(meta.agentRole || meta.agent_role || '').trim();
    if (role !== 'worker' || meta.workerTerminal !== true) return false;
    const access = options?.getAccess?.();
    const lease = access?.capture?.();
    if (!access || !lease || access.isCurrent(lease) !== true) return false;
    const provider = String(options.agentTypeForSession?.(session) || '');
    const key = `${provider}:${workerId}`;
    const id = nativeTabId(workerId, key);
    if (!claimDesktopNavigation(workerId, key, access, lease)) return false;
    const previous = tabs.get(id);
    if (previous?.lease !== lease) navigation.delete(id);
    tabs.set(id, {
      id, leadId: workerId, key, source: 'worker', lease, trigger: document.activeElement,
      parentId: String(meta.parentAgentSessionId || meta.parent_agent_session_id || ''),
      child: {
        id: workerId, key, provider,
        label: String(options.activeSessionDisplayLabel?.(session, workerId) || ''),
        model: String(meta.model_selected || meta.model_id || ''), status: 'Exited',
      },
    });
    placeReviewTab(workerId, id);
    options.activateTab?.(id);
    return true;
  }
  function restoreHashView(leadIdValue, keyValue) {
    const leadId = String(leadIdValue || ''), key = String(keyValue || '');
    if (!desktop || !leadId || leadId.length > 256 || !key || key.length > 256 || /[\u0000-\u0020\u007f]/.test(key)) return false;
    const separator = key.indexOf(':');
    const provider = key.slice(0, separator);
    if (separator < 1 || separator === key.length - 1 || !['claude', 'codex'].includes(provider)) return false;
    const options = desktopOptions;
    const access = options?.getAccess?.(), lease = access?.capture?.();
    const lead = options?.getState?.()?.sessions?.get(leadId);
    if (!access || !lease || access.isCurrent(lease) !== true || !lead) return false;
    const item = lead.meta?.native_subagents?.items?.find(candidate => candidate?.key === key);
    if (!item || (item.provider && item.provider !== provider)) return false;
    const childId = String(item.id || key.slice(separator + 1));
    const child = {
      id: childId, key, leadId, provider,
      label: String(item.label || ''), kind: String(item.kind || ''),
      model: String(item.model || ''), status: String(item.status || ''),
    };
    const id = nativeTabId(leadId, key);
    const existing = tabs.get(id);
    if (existing?.lease === lease && isSelected(leadId, key)) return true;
    if (existing?.lease !== lease) navigation.delete(id);
    const trigger = Array.from(document.querySelectorAll('[data-native-review-lead][data-native-review-key]'))
      .find(row => row.dataset.nativeReviewLead === leadId && row.dataset.nativeReviewKey === key) || null;
    tabs.set(id, { id, leadId, key, child, trigger, lease });
    if (!existing) options.registerTab?.(id);
    options.activateTab?.(id);
    return true;
  }
  function removeTab(id) {
    const key = String(id || '');
    const removed = tabs.delete(key);
    navigation.delete(key);
    if (state.tabId === key) close();
    return removed;
  }
  function deactivate() {
    if (desktop && state.tabId) close();
  }
  function routeActivation(id) {
    // An exited routed worker opens its read-only transcript tab instead of a blank xterm.
    if (!hasTab(id) && openWorker(id)) return true;
    const activeId = window._ctmState?.activeTab;
    if (hasTab(id)) {
      if (activeId !== id && hasTab(activeId)) deactivate();
      if (typeof window._activateTabWithSurfaceResumePolicy !== 'function') return false;
      window._activateTabWithSurfaceResumePolicy(id);
      return true;
    }
    if (hasTab(activeId)) deactivate();
    return false;
  }
  function retire() {
    const ids = tabIds();
    close(); tabs.clear(); navigation.clear();
    desktopOptions?.retireTabs?.(ids);
  }
  function retireLease(lease) {
    const ids = tabIds().filter(id => tabs.get(id)?.lease === lease);
    ids.forEach(id => { tabs.delete(id); navigation.delete(id); });
    if (state.lease === lease) close();
    desktopOptions?.retireTabs?.(ids);
  }
  function defaultDesktopOptions() {
    return {
      getAccess: () => window.CTMRootPrivateAccess,
      getState: () => window._ctmState,
      activeSessionDisplayLabel: window.activeSessionDisplayLabel,
      // The sidebar's own provider derivation (index.html `_clientAgentTypeForSession`), read lazily
      // so a worker's key always carries the agent the sidebar row shows.
      agentTypeForSession: (session) => window._clientAgentTypeForSession?.(session),
      sessionItemClick: window.sessionItemClick,
      registerTab: (id) => {
        const app = window._ctmState;
        if (app && !app.tabOrder.includes(id)) app.tabOrder.push(id);
        window.renderTabs?.(true);
      },
      activateTab: (id) => window.activateTab?.(id),
      closeTab: (id) => window.closeSpecialTab?.(id),
      retireTabs: (ids) => {
        const app = window._ctmState;
        if (!app) return;
        const retired = new Set(ids);
        app.tabOrder = app.tabOrder.filter((id) => !retired.has(id));
        if (retired.has(app.activeTab)) { app.activeTab = null; window._declareView?.('close'); }
        window.renderTabs?.(true);
      },
    };
  }
  function bindDesktop(deps) {
    desktopOptions = deps || defaultDesktopOptions();
    document.addEventListener('click', (event) => { if (event.target?.closest?.('.sessions-overview-tab')) deactivate(); }, true);
    const activate = (row) => registerTab(row);
    const onClick = (event) => {
      const row = event.target?.closest?.('[data-native-review-lead][data-native-review-key]');
      if (!row) return;
      event.preventDefault(); event.stopImmediatePropagation(); activate(row, event);
    };
    const onKeydown = (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const row = event.target?.closest?.('[data-native-review-lead][data-native-review-key]');
      if (!row || event.target?.closest?.('button, a, input, select, textarea, [contenteditable="true"]')) return;
      event.preventDefault(); event.stopImmediatePropagation(); activate(row, event);
    };
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeydown, true);
  }
  function createMobileAdapter(deps) {
    const options = deps || {};
    // One open() option shape for both phone sources: a native child row (endpointFor) and a routed
    // worker card (workerEndpoint). The lease/runtime verification is byte-identical.
    const mobileOptions = ({ leadId, key, child, source, parentId, leadLabel, trigger, lease, url }) => {
      const runtime = options.getRuntime?.();
      const invalid = (captured) => captured !== lease || runtime !== options.getRuntime?.()
        || !options.privateLeaseCurrent?.(captured) || !runtime || runtime.isCurrent(captured) !== true;
      return {
        leadId, key, child, source, parentId, leadLabel, trigger, lease,
        verifyLease: async (captured) => {
          if (invalid(captured)) return false;
          const verified = await runtime.verifyCurrent(captured) === true;
          return verified && !invalid(captured);
        },
        onOpenLead: (id) => options.openDetail?.(id),
        requestPage: async ({ cursor, signal }) => {
          if (invalid(lease)) throw Object.assign(new Error('access changed'), { code: 'private_scope_changed' });
          const page = await options.api(url(cursor), { signal });
          if (invalid(lease) || signal.aborted) throw Object.assign(new Error('access changed'), { code: 'private_scope_changed' });
          return page;
        },
      };
    };
    const leaseBlocked = (lease) => !lease || !options.isReady?.() || !options.privateLeaseCurrent?.(lease);
    return Object.freeze({
      activate(row) {
        const leadId = String(row?.dataset?.nativeReviewLead || '');
        const key = String(row?.dataset?.nativeReviewKey || '');
        const lease = options.getLease?.();
        if (!leadId || !key || leaseBlocked(lease)) return false;
        return open(mobileOptions({
          leadId, key, child: rowChild(row, key), source: 'native', parentId: '', trigger: row, lease,
          leadLabel: options.getLeadLabel?.(leadId) || leadId,
          url: (cursor) => endpointFor(leadId, key, cursor),
        }));
      },
      // An EXITED routed worker card opens the same dialog with the worker source; a live
      // worker card (or any other card) returns false and the ordinary detail opens unchanged.
      openWorker(card) {
        const workerId = String(card?.id || '');
        const meta = card || {};
        if (!workerId || String(meta.agentRole || meta.agent_role || '').trim() !== 'worker' || meta.workerTerminal !== true) return false;
        const lease = options.getLease?.();
        if (leaseBlocked(lease)) return false;
        const provider = String(card.agent || card.provider || '');
        const key = `${provider}:${workerId}`;
        const parentId = String(card.parentAgentSessionId || card.parent_agent_session_id || '');
        return open(mobileOptions({
          leadId: workerId, key, source: 'worker', parentId, leadLabel: options.getLeadLabel?.(parentId) || 'lead',
          trigger: document.activeElement, lease,
          child: {
            id: workerId, key, provider,
            label: String((typeof titleViewText === 'function' ? titleViewText(card.titleView || (typeof legacyTitleView === 'function' ? legacyTitleView(card) : null)) : '') || workerId),
            model: String(card.model || ''), status: 'Exited',
          },
          url: (cursor) => workerEndpoint(workerId, cursor),
        }));
      },
    });
  }
  // The conversation log's own disclosure. MR renders the header as a div role=button, so it
  // is never pruned by the sanitizer's <button> pass; toggling it here records the user's choice
  // in state.turnOpen, which survives every later page re-render.
  function togglePromptTurn(event) {
    const header = event.target?.closest?.('.prompt-turn-header');
    if (!header || !host.contains(header)) return false;
    if (window.getSelection?.()?.toString()) return true;
    if (event.target.closest('a, button, input, select, textarea')) return true;
    const turn = header.closest('section.prompt-turn');
    if (!turn) return true;
    const expanded = turn.classList.toggle('expanded');
    header.setAttribute('aria-expanded', String(expanded));
    state.turnOpen.set(String(turn.dataset.turnKey || ''), expanded);
    return true;
  }
  function localDisclosure(event) {
    if (togglePromptTurn(event)) return;
    const target = event.target?.closest?.('.thought-group > .thought-group-header, .review-msg.tool-card, .thinking-block:not(.encrypted), .context-note, .skill-body, .local-cmd, .summary .msg-header, .diff-header, .msg-expand, .msg-raw-btn');
    if (!target || !host.contains(target)) return;
    if (event.target.closest('.msg-text') && !target.matches('.msg-raw-btn, .msg-expand')) return;
    if (target.closest('a, button, input, select, textarea') && !target.matches('.msg-expand, .msg-raw-btn')) return;
    if (window.getSelection?.()?.toString()) return;
    if (target.matches('.msg-expand')) {
      const text = target.previousElementSibling;
      if (text?.classList.contains('msg-text')) { text.classList.toggle('collapsed'); target.setAttribute('aria-expanded', String(!text.classList.contains('collapsed'))); }
      return;
    }
    if (target.matches('.msg-raw-btn')) {
      window.MR?.toggleRawJson?.(target);
      const raw = target.closest('[data-raw-json]')?.querySelector('.msg-raw-json');
      target.setAttribute('aria-expanded', String(Boolean(raw && !raw.classList.contains('hidden'))));
      event.stopPropagation(); return;
    }
    if (target.matches('.diff-header')) {
      const collapsed = target.parentElement?.classList.toggle('collapsed');
      target.setAttribute('aria-expanded', String(!collapsed)); return;
    }
    const root = target.matches('.thought-group > .thought-group-header') ? target.parentElement
      : target.matches('.summary .msg-header') ? target.parentElement : target;
    const expanded = root.classList.toggle('expanded');
    root.setAttribute('aria-expanded', String(expanded));
    target.setAttribute('aria-expanded', String(expanded));
  }
  host.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  host.addEventListener('submit', (event) => { event.preventDefault(); event.stopImmediatePropagation(); });
  host.addEventListener('click', (event) => {
    if (!desktop && event.target === host) { close(); return; }
    const button = event.target.closest('button');
    if (button?.dataset.reviewClose) {
      if (desktop && state.tabId) desktopOptions?.closeTab?.(state.tabId);
      else close();
    }
    else if (button?.dataset.reviewParent) { const openLead = state.onOpenLead; const leadId = state.parentId || currentLeadId; close(); openLead?.(leadId); }
    else if (button?.dataset.reviewRefresh) refresh();
    else if (button?.dataset.reviewRetry) void loadPage();
    else localDisclosure(event);
  });
  host.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.target.matches('.prompt-turn-header[role="button"]')) { event.preventDefault(); togglePromptTurn(event); return; }
    if (event.target.matches('.thought-group-header[role="button"], .review-msg.tool-card[role="button"], .thinking-block:not(.encrypted)[role="button"], .context-note[role="button"], .skill-body[role="button"], .local-cmd[role="button"], .summary .msg-header[role="button"], .diff-header[role="button"]')) {
      event.preventDefault(); localDisclosure(event);
    }
  });
  window.CTMNativeSubagentReview = {
    open, close, retire, bindDesktop, createMobileAdapter, openWorker,
    hasTab, tabInfo, tabIds, isSelected, reconcileForSessionList, isPanelId, tabLabel, tabUnit, tabNodeFor, insertLegacyTab, createTabNode, selectTab, removeTab, deactivate, routeActivation, restoreHashView,
  };
})();

'use strict';
// Memda Chat view.
//
// Chat is THREADS: `chat_threads.id === chat_messages.session_id`, so a thread is
// an explicit conversation id and Home is the literal `'default'`. This view owns
// exactly one thing — the thread list and the per-thread identity (title, kind,
// pin, archive, new chat) — and delegates the conversation itself to the shared
// module through its single entry point
// `MemdaChatConversation.mount(pane, ctx, threadId) -> { unmount() }`, which the
// phone mounts too. The conversation / streaming code is NOT duplicated here.
//
// Native shell view: transport from `ctx.api`, abort through `ctx.signal`, and
// every async write gated on `ctx.isCurrent()`. On a narrow viewport the list is
// a drawer toggled by the header button; the media query lives in
// public/css/memda.css, never in a `surface ===` gate (view-boundary lint).
//
// UMD wrapper mirrors public/js/memda/shell.js: browser global
// (`window.MemdaChatView`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaChatView = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  var HOME_ID = 'default';
  var NARROW_MAX_PX = 768;
  var KIND_LABELS = {
    home: 'Home',
    chat: 'Chat',
    review: 'Review',
    slack: 'Slack',
    job: 'Job',
  };
  var LIST_QUERY = '/chat/threads?include_archived=1&limit=200';
  // the sidebar groups threads by kind. Only the un-headed Home + pinned
  // block at the top sits outside these groups; `collapsible` marks the groups
  // whose header is a toggle (state remembered in localStorage).
  var GROUP_COLLAPSE_KEY = 'memda.chat.groupCollapsed';
  var GROUPS = [
    { key: 'chat', label: 'Chats', collapsible: false },
    { key: 'slack', label: 'Slack', collapsible: true },
    { key: 'job', label: 'Jobs', collapsible: true },
  ];

  // Mirrors the Memda chat-thread store's `classifyThreadId` — the view must
  // be able to name a thread the server minted (review-<ctmSessionId>,
  // slack-<team>-<ch>-<ts>, job-<id>) even before the list arrives, because
  // "Discuss in Memda chat" opens a thread the server ensures on first message.
  function classifyThreadId(id) {
    var value = id == null ? '' : String(id);
    if (value === HOME_ID) return { kind: 'home', ref: null };
    if (value.indexOf('review-') === 0 && value.length > 'review-'.length) {
      return { kind: 'review', ref: value.slice('review-'.length) };
    }
    if (value.indexOf('slack-') === 0) return { kind: 'slack', ref: value.slice('slack-'.length) || null };
    if (value.indexOf('job-') === 0 && value.length > 'job-'.length) {
      return { kind: 'job', ref: value.slice('job-'.length) };
    }
    return { kind: 'chat', ref: null };
  }

  function isHome(thread) {
    return !!thread && (thread.id === HOME_ID || thread.kind === 'home');
  }

  function updatedAt(thread) {
    var value = Number(thread && thread.updated_at_ms);
    return isFinite(value) ? value : 0;
  }

  // Home first and always at the top, then pinned, then most recently updated.
  // The server orders the same way; sorting here keeps the list correct for a
  // locally-created thread that has not been re-read yet.
  function sortThreads(list) {
    return (list || []).slice().sort(function(a, b) {
      var aHome = isHome(a) ? 1 : 0;
      var bHome = isHome(b) ? 1 : 0;
      if (aHome !== bHome) return bHome - aHome;
      var aPin = a && a.pinned ? 1 : 0;
      var bPin = b && b.pinned ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      var diff = updatedAt(b) - updatedAt(a);
      if (diff) return diff;
      return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
    });
  }

  // The group a thread belongs to. Unknown/server-added kinds share
  // "Chats" so a thread can never vanish from the sidebar because this view did
  // not know its kind.
  function groupKeyFor(thread) {
    var kind = (thread && thread.kind) || classifyThreadId(thread && thread.id).kind;
    if (kind === 'slack') return 'slack';
    if (kind === 'job') return 'job';
    return 'chat';
  }

  // The host's localStorage, or null when there is none to use (a bare page or
  // the Node test shim has none; Node's experimental global has no getItem).
  // Reading the property itself throws in a browser with storage disabled —
  // REPORT and carry on with everything expanded.
  function collapseStorage() {
    var storage = null;
    try {
      storage = typeof localStorage === 'undefined' ? null : localStorage;
      if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') return null;
    } catch (error) {
      console.warn('[memda-chat] localStorage is unavailable for ' + GROUP_COLLAPSE_KEY, error);
      return null;
    }
    return storage;
  }

  // the collapse state is remembered across reloads under one
  // localStorage key as {"slack":bool,"job":bool}. A read failure (storage
  // disabled / throwing accessor) or a corrupt value falls back to "everything
  // expanded", so the sidebar always renders.
  function readCollapsedGroups() {
    var state = { slack: false, job: false };
    var storage = collapseStorage();
    if (!storage) return state;
    var raw = null;
    try {
      raw = storage.getItem(GROUP_COLLAPSE_KEY);
    } catch (error) {
      console.warn('[memda-chat] could not read ' + GROUP_COLLAPSE_KEY, error);
      return state;
    }
    if (!raw) return state;
    var parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      console.warn('[memda-chat] ignoring unparsable ' + GROUP_COLLAPSE_KEY, error);
      return state;
    }
    if (!parsed || typeof parsed !== 'object') return state;
    state.slack = parsed.slack === true;
    state.job = parsed.job === true;
    return state;
  }

  // REPORT-and-continue: a write failure (quota, disabled storage) must not
  // break the toggle the owner just made in memory.
  function writeCollapsedGroups(state) {
    var storage = collapseStorage();
    if (!storage) return;
    try {
      storage.setItem(GROUP_COLLAPSE_KEY, JSON.stringify({
        slack: !!(state && state.slack),
        job: !!(state && state.job),
      }));
    } catch (error) {
      console.warn('[memda-chat] could not persist ' + GROUP_COLLAPSE_KEY, error);
    }
  }

  function relativeTime(ms) {
    var diff = Date.now() - Number(ms);
    if (!isFinite(diff) || diff < 0) diff = 0;
    var minutes = Math.floor(diff / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + 'm ago';
    var hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    return Math.floor(hours / 24) + 'd ago';
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function button(className, text, action) {
    var node = el('button', className, text);
    node.type = 'button';
    if (action) node.dataset.memdaChatAction = action;
    return node;
  }

  function setText(node, text) {
    if (node) node.textContent = text === undefined || text === null ? '' : String(text);
  }

  function setHidden(node, hidden) {
    if (node) node.hidden = !!hidden;
  }

  function errorText(error, fallback) {
    var message = error && (error.message || error.error);
    return message ? String(message) : (fallback || 'Request failed');
  }

  // window.matchMedia is absent in the Node test DOM shim; innerWidth is the
  // fallback, and "wide" is the safe default (the drawer is a narrow-only mode).
  function isNarrowViewport() {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        var query = window.matchMedia('(max-width: ' + NARROW_MAX_PX + 'px)');
        if (query && typeof query.matches === 'boolean') return query.matches;
      } catch (error) {
        // expected: a host without matchMedia support — fall through to innerWidth
        void error;
      }
    }
    if (typeof window !== 'undefined' && typeof window.innerWidth === 'number') {
      return window.innerWidth <= NARROW_MAX_PX;
    }
    return false;
  }

  // The conversation renderer is the SHARED module:
  // public/js/memda/chat-conversation.js, mounted as
  // `MemdaChatConversation.mount(pane, ctx, threadId) -> { unmount() }`. It was
  // memda.js's MD.renderChatConversation, which only the desktop could reach.
  // Resolved lazily so this view loads (and unit-tests) without the module.
  function conversationRenderer() {
    var scope = typeof globalThis !== 'undefined' ? globalThis : null;
    var mod = scope && scope.MemdaChatConversation;
    return mod && typeof mod.mount === 'function' ? mod : null;
  }

  // The thread header. Built in one place, on BOTH surfaces — the
  // narrow ⇄ wide difference is CSS (public/css/memda.css), never a branch here.
  //   · ☰ the drawer toggle. Its text stays "Threads" (parity + tests); narrow
  //     CSS swaps in the glyph and keeps the accessible name.
  //   · 🔍 `.md-chat-search-toggle` — shows the conversation's tool row.
  //   · ⋯ `.md-chat-more` — opens `.md-chat-header-actions` (Rename/Pin/Archive
  //     and the inline rename input) as a menu on narrow; inline on wide.
  // `data-memda-action` is written the way shell.js writes it — dataset AND
  // attribute — so the test shim and a real browser read the same thing.
  function buildHeader() {
    var header = el('div', 'md-chat-header');
    var drawerBtn = button('md-chat-drawer-toggle', 'Threads', 'toggle-list');
    drawerBtn.title = 'Show threads';
    drawerBtn.setAttribute('aria-label', 'Threads');
    var titleEl = el('span', 'md-chat-title', '');
    var kindEl = el('span', 'md-chat-kind', '');
    var searchToggle = el('button', 'md-chat-search-toggle', '🔍');
    searchToggle.type = 'button';
    searchToggle.dataset.memdaAction = 'chat:search-toggle';
    searchToggle.setAttribute('data-memda-action', 'chat:search-toggle');
    searchToggle.setAttribute('aria-label', 'Search this chat');
    searchToggle.setAttribute('aria-pressed', 'false');
    var moreBtn = el('button', 'md-chat-more', '⋯');
    moreBtn.type = 'button';
    moreBtn.dataset.memdaAction = 'chat:more';
    moreBtn.setAttribute('data-memda-action', 'chat:more');
    moreBtn.setAttribute('aria-label', 'Thread actions');
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', 'false');
    var actions = el('div', 'md-chat-header-actions');
    var renameBtn = button('md-chat-action', 'Rename', 'rename');
    var pinBtn = button('md-chat-action', 'Pin', 'pin');
    var archiveBtn = button('md-chat-action', 'Archive', 'archive');
    var renameInput = el('input', 'md-chat-rename-input');
    renameInput.type = 'text';
    renameInput.hidden = true;
    var renameSaveBtn = button('md-chat-action md-chat-rename-save', 'Save', 'rename-save');
    renameSaveBtn.hidden = true;
    actions.appendChild(renameBtn);
    actions.appendChild(pinBtn);
    actions.appendChild(archiveBtn);
    actions.appendChild(renameInput);
    actions.appendChild(renameSaveBtn);
    var headerError = el('div', 'md-chat-header-error', '');
    headerError.hidden = true;
    header.appendChild(drawerBtn);
    header.appendChild(titleEl);
    header.appendChild(kindEl);
    header.appendChild(searchToggle);
    header.appendChild(moreBtn);
    header.appendChild(actions);
    header.appendChild(headerError);
    return {
      header: header,
      drawerBtn: drawerBtn,
      titleEl: titleEl,
      kindEl: kindEl,
      searchToggle: searchToggle,
      moreBtn: moreBtn,
      actions: actions,
      renameBtn: renameBtn,
      pinBtn: pinBtn,
      archiveBtn: archiveBtn,
      renameInput: renameInput,
      renameSaveBtn: renameSaveBtn,
      headerError: headerError,
    };
  }

  // the state of the two on-demand narrow-header controls and
  // their two document-level close paths. The whole state is a class on an
  // element the view owns plus its ARIA mirror; what the class DOES is CSS.
  // `unbind()` removes both listeners — nothing outlives the view.
  function createHeaderControls(refs) {
    var root = refs.root;
    var header = refs.header;

    // `.md-chat-search-open` on the chat root shows the tool row.
    function setSearchOpen(open) {
      var next = !!open;
      if (next) root.classList.add('md-chat-search-open');
      else root.classList.remove('md-chat-search-open');
      refs.searchToggle.setAttribute('aria-pressed', next ? 'true' : 'false');
    }

    // `.md-chat-actions-open` on the header shows the menu.
    function setActionsOpen(open) {
      var next = !!open;
      if (next) header.classList.add('md-chat-actions-open');
      else header.classList.remove('md-chat-actions-open');
      refs.moreBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
    }

    function isActionsOpen() {
      return typeof header.classList !== 'undefined' && header.classList.contains('md-chat-actions-open');
    }

    // The search input belongs to the conversation (chat-conversation.js, FROZEN),
    // which re-renders its own subtree — so it is queried at click time and never
    // cached. The class selector is the shim-safe spelling of the same element.
    function searchInput() {
      if (!root.querySelector) return null;
      return root.querySelector('#md-chat-search') || root.querySelector('.md-chat-search-input') || null;
    }

    function toggleSearch() {
      var open = !root.classList.contains('md-chat-search-open');
      setSearchOpen(open);
      if (!open) return;
      var input = searchInput();
      if (input && typeof input.focus === 'function') input.focus();
    }

    // Escape, and a pointerdown outside the header. The parent walk (rather than
    // Node.contains) keeps working over the minimal DOM shim the unit tests mount.
    function onKeydown(event) {
      if (!isActionsOpen()) return;
      var key = event && event.key;
      if (key === 'Escape' || key === 'Esc') setActionsOpen(false);
    }

    function onPointerdown(event) {
      if (!isActionsOpen()) return;
      for (var node = event && event.target; node; node = node.parentNode) {
        if (node === header) return;
      }
      setActionsOpen(false);
    }

    var documentBound = false;
    if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onKeydown);
      document.addEventListener('pointerdown', onPointerdown);
      documentBound = true;
    }

    return {
      setSearchOpen: setSearchOpen,
      setActionsOpen: setActionsOpen,
      isActionsOpen: isActionsOpen,
      toggleSearch: toggleSearch,
      toggleActions: function toggleActions() { setActionsOpen(!isActionsOpen()); },
      unbind: function unbind() {
        if (!documentBound) return;
        document.removeEventListener('keydown', onKeydown);
        document.removeEventListener('pointerdown', onPointerdown);
        documentBound = false;
      },
    };
  }

  // the inline rename input's keys. Enter saves, Escape cancels, and either
  // way the ⋯ popover closes behind the edit (`api` is the view's own state).
  function onRenameKeydown(event, api) {
    if (!event) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      api.submit();
      if (!api.isOpen()) api.closeActions();
    }
    if (event.key === 'Escape') {
      api.cancel();
      api.closeActions();
    }
  }

  function mount(container, ctx) {
    var api = ctx.api;
    var unmounted = false;
    var threads = [];
    var selectedId = null;
    var showArchived = false;
    var renameOpen = false;
    // the thread id the header was last drawn for. The ⋯ popover belongs to
    // one thread, so a header draw for a DIFFERENT thread closes it.
    var renderedThreadId = null;
    // the persisted Slack/Jobs collapse state, read once per mount (a
    // reload therefore restores it) and written on every toggle.
    var collapsedGroups = readCollapsedGroups();
    var listSeq = 0;        // thread-list ordering guard
    var selectionSeq = 0;   // per-selection ctx guard (a stale load is dropped)
    var conversation = null; // the mounted conversation handle (MemdaChatConversation)

    var root = el('div', 'memda-chat');
    var listPane = el('div', 'memda-chat-threads-pane');
    var listHead = el('div', 'md-chat-threads-head');
    var newBtn = button('md-chat-new', 'New chat', 'new');
    var archivedLabel = el('label', 'md-chat-archived-toggle');
    var archivedBox = el('input', 'md-chat-archived-box');
    archivedBox.type = 'checkbox';
    archivedBox.dataset.memdaChatAction = 'show-archived';
    archivedLabel.appendChild(archivedBox);
    archivedLabel.appendChild(el('span', 'md-chat-archived-label', 'Show archived'));
    listHead.appendChild(newBtn);
    listHead.appendChild(archivedLabel);
    var listBody = el('div', 'md-chat-threads');
    var listEmpty = el('div', 'md-chat-threads-empty', 'No threads yet.');
    var listError = el('div', 'md-chat-threads-error', '');
    listError.hidden = true;
    listPane.appendChild(listHead);
    listPane.appendChild(listBody);
    listPane.appendChild(listEmpty);
    listPane.appendChild(listError);

    var main = el('div', 'memda-chat-main');
    var built = buildHeader();
    var header = built.header;
    var drawerBtn = built.drawerBtn;
    var titleEl = built.titleEl;
    var kindEl = built.kindEl;
    var searchToggle = built.searchToggle;
    var moreBtn = built.moreBtn;
    var renameBtn = built.renameBtn;
    var pinBtn = built.pinBtn;
    var archiveBtn = built.archiveBtn;
    var renameInput = built.renameInput;
    var renameSaveBtn = built.renameSaveBtn;
    var headerError = built.headerError;
    var controls = createHeaderControls({ root: root, header: header, searchToggle: searchToggle, moreBtn: moreBtn });
    var renameEdit = {
      submit: function() { submitRename(); },
      isOpen: function() { return renameOpen; },
      cancel: function() { renameOpen = false; renderHeader(); },
      closeActions: function() { controls.setActionsOpen(false); },
    };
    var pane = el('div', 'md-chat-conversation');
    main.appendChild(header);
    main.appendChild(pane);

    root.appendChild(listPane);
    root.appendChild(main);
    container.appendChild(root);

    function refreshBadges() {
      if (typeof ctx.refreshBadges === 'function') ctx.refreshBadges();
    }

    function clearNode(node) {
      if (!node) return;
      while (node.firstChild) node.removeChild(node.firstChild);
    }

    function clearHeaderError() {
      setText(headerError, '');
      setHidden(headerError, true);
    }

    function showHeaderError(error, fallback) {
      setText(headerError, errorText(error, fallback));
      setHidden(headerError, false);
    }

    function findThread(id) {
      for (var i = 0; i < threads.length; i += 1) {
        if (threads[i] && threads[i].id === id) return threads[i];
      }
      return null;
    }

    // A thread the list does not carry (yet): an id minted by another surface
    // (review-<ctmSessionId> from the CTM review panel) is rendered as its own
    // kind instead of vanishing. The server ensures the row on the first message.
    function syntheticThread(id) {
      var classified = classifyThreadId(id);
      return {
        id: String(id),
        title: classified.kind === 'home' ? 'Home' : 'New chat',
        kind: classified.kind,
        ref: classified.ref,
        pinned: 0,
        archived: false,
        updated_at_ms: 0,
        _unlisted: true,
      };
    }

    function selectedThread() {
      if (selectedId == null) return null;
      return findThread(selectedId) || syntheticThread(selectedId);
    }

    function visibleThreads() {
      return sortThreads(threads).filter(function(thread) {
        return showArchived || !(thread && thread.archived);
      });
    }

    function threadRow(thread) {
      var row = el('div', 'md-chat-thread');
      row.dataset.memdaThreadId = thread.id;
      row.dataset.memdaThreadKind = thread.kind || classifyThreadId(thread.id).kind;
      row.dataset.pinned = thread.pinned ? '1' : '0';
      row.dataset.archived = thread.archived ? '1' : '0';
      if (thread.archived) row.className += ' md-chat-thread--archived';
      if (thread.id === selectedId) row.className += ' md-chat-thread--active';
      var open = button('md-chat-thread-open', thread.title || thread.id, 'open');
      open.dataset.memdaThreadId = thread.id;
      // One handler, on the row: a click on the button bubbles to it, so a
      // second handler on the button would select the thread twice.
      row.onclick = function() { selectThread(thread.id, { skipRefresh: true }); };
      row.appendChild(open);
      row.appendChild(el('span', 'md-chat-thread-kind', KIND_LABELS[thread.kind] || thread.kind || 'Chat'));
      if (thread.archived) row.appendChild(el('span', 'md-chat-thread-archived', 'archived'));
      row.appendChild(el('span', 'md-chat-thread-time', relativeTime(updatedAt(thread))));
      return row;
    }

    // The group of the thread the owner has open. It is always rendered
    // expanded, whatever the stored collapse state says, so selecting a
    // thread can never leave that thread hidden inside its own group.
    function activeGroupKey() {
      if (selectedId == null) return null;
      var thread = findThread(selectedId) || syntheticThread(selectedId);
      if (!thread || isHome(thread)) return null;
      return groupKeyFor(thread);
    }

    function isGroupCollapsed(key) {
      if (key === activeGroupKey()) return false;
      return !!collapsedGroups[key];
    }

    function toggleGroup(key) {
      // The group holding the open thread is always expanded, so
      // its own header cannot collapse it: the click is a no-op rather than a
      // flip the very next render would silently undo.
      if (key === activeGroupKey()) return;
      collapsedGroups[key] = !collapsedGroups[key];
      writeCollapsedGroups(collapsedGroups);
      renderList();
    }

    // A header row: name + count. Slack/Jobs are collapsible, so their header
    // is a <button> carrying aria-expanded; "Chats" always shows its rows, so
    // its header is a plain row.
    function groupHeader(group, count) {
      var collapsed = isGroupCollapsed(group.key);
      var head = group.collapsible
        ? button('md-chat-group-head', null, 'toggle-group')
        : el('div', 'md-chat-group-head');
      head.dataset.memdaChatGroup = group.key;
      if (group.collapsible) {
        head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        head.onclick = function() { toggleGroup(group.key); };
      }
      head.appendChild(el('span', 'md-chat-group-label', group.label));
      head.appendChild(el('span', 'md-chat-group-count', String(count)));
      return head;
    }

    function renderList() {
      clearNode(listBody);
      var rows = visibleThreads();
      setHidden(listEmpty, rows.length > 0);

      // Home + pinned keep the top of the list, un-headed, exactly as
      // before. Everything else is bucketed by kind in GROUPS order; each
      // bucket keeps the updated_at_ms desc order visibleThreads() established
      // (bucketing is a stable filter, so the sort is preserved).
      var pinnedBlock = [];
      var buckets = { chat: [], slack: [], job: [] };
      rows.forEach(function(thread) {
        if (isHome(thread) || (thread && thread.pinned)) pinnedBlock.push(thread);
        else buckets[groupKeyFor(thread)].push(thread);
      });
      pinnedBlock.forEach(function(thread) { listBody.appendChild(threadRow(thread)); });
      GROUPS.forEach(function(group) {
        var items = buckets[group.key];
        if (!items.length) return; // an empty group renders nothing at all
        listBody.appendChild(groupHeader(group, items.length));
        if (isGroupCollapsed(group.key)) return;
        items.forEach(function(thread) { listBody.appendChild(threadRow(thread)); });
      });
    }

    function renderHeader() {
      var thread = selectedThread();
      clearHeaderError();
      if (!thread) {
        renderedThreadId = null;
        controls.setActionsOpen(false);
        setText(titleEl, '');
        setText(kindEl, '');
        setHidden(kindEl, true);
        renameBtn.disabled = true;
        pinBtn.disabled = true;
        archiveBtn.disabled = true;
        return;
      }
      // the popover belongs to the thread it was opened over, so a header
      // draw for another thread closes it (switching threads, archiving away).
      if (thread.id !== renderedThreadId) {
        renderedThreadId = thread.id;
        controls.setActionsOpen(false);
      }
      var title = thread.title || thread.id;
      var kindLabel = KIND_LABELS[thread.kind] || thread.kind || 'Chat';
      setText(titleEl, title);
      setText(kindEl, kindLabel);
      // the badge is only worth a row when it says something the title does
      // not — a Home thread is titled "Home", so the badge would repeat it. Both
      // surfaces; the label is compared case-insensitively and trimmed.
      setHidden(kindEl, String(kindLabel).trim().toLowerCase() === String(title).trim().toLowerCase());
      var home = isHome(thread);
      renameBtn.disabled = home;
      archiveBtn.disabled = home;
      pinBtn.disabled = false;
      pinBtn.textContent = thread.pinned ? 'Unpin' : 'Pin';
      archiveBtn.textContent = thread.archived ? 'Restore' : 'Archive';
      renameInput.hidden = !renameOpen;
      renameSaveBtn.hidden = !renameOpen;
      renameBtn.hidden = renameOpen;
      if (renameOpen) renameInput.value = thread.title || '';
    }

    function render() {
      renderList();
      renderHeader();
    }

    // A ctx whose isCurrent() is true only while THIS view is mounted and the
    // selection has not moved on, so an in-flight history load for thread A can
    // never paint into the pane after the owner switched to thread B.
    function selectionCtx(seq) {
      return {
        api: ctx.api,
        // the shell's Location control for this surface, forwarded to
        // the conversation (it renders it in the composer search bar).
        location: ctx.location,
        signal: ctx.signal,
        surface: ctx.surface,
        params: ctx.params,
        isCurrent: function() { return ctx.isCurrent() && seq === selectionSeq; },
        navigate: function(id, params) { if (typeof ctx.navigate === 'function') ctx.navigate(id, params); },
        refreshBadges: refreshBadges,
      };
    }

    function openConversation(thread) {
      selectionSeq += 1;
      var seq = selectionSeq;
      pane.dataset.memdaThreadId = thread.id;
      // Unmount the previous conversation first: its module state is a singleton,
      // so leaving a stale handle attached would keep its listener alive.
      if (conversation && typeof conversation.unmount === 'function') conversation.unmount();
      conversation = null;
      var renderer = conversationRenderer();
      if (!renderer) {
        // No renderer installed (a bare page / a unit test): say so instead of
        // rendering a second, divergent copy of the conversation.
        pane.appendChild(el('div', 'memda-empty', 'The chat renderer is not loaded.'));
        return;
      }
      conversation = renderer.mount(pane, selectionCtx(seq), thread.id) || null;
    }

    function selectThread(id, opts) {
      if (id == null || id === '') return;
      selectedId = String(id);
      renameOpen = false;
      root.classList.remove('md-chat-list-open');
      render();
      openConversation(selectedThread());
      if (!(opts && opts.skipRefresh)) refreshBadges();
    }

    function loadThreads() {
      listSeq += 1;
      var seq = listSeq;
      api.get(LIST_QUERY, { signal: ctx.signal })
        .then(function(result) {
          if (!ctx.isCurrent() || seq !== listSeq || unmounted) return;
          threads = (result && Array.isArray(result.threads)) ? result.threads.slice() : [];
          setText(listError, '');
          setHidden(listError, true);
          render();
        })
        .catch(function(error) {
          if (!ctx.isCurrent() || seq !== listSeq || unmounted) return;
          clearNode(listBody);
          setHidden(listEmpty, true);
          setText(listError, errorText(error, 'Could not load threads'));
          setHidden(listError, false);
        });
    }

    function patchThread(id, patch, onDone) {
      return api.patch('/chat/threads/' + encodeURIComponent(id), patch, { signal: ctx.signal })
        .then(function(result) {
          if (!ctx.isCurrent() || unmounted) return null;
          var updated = (result && result.thread) || null;
          var existing = findThread(id);
          if (existing && updated) {
            Object.keys(updated).forEach(function(key) { existing[key] = updated[key]; });
          }
          clearHeaderError();
          render();
          if (onDone) onDone(existing || updated);
          return updated;
        })
        .catch(function(error) {
          if (!ctx.isCurrent() || unmounted) return null;
          showHeaderError(error, 'Could not update this thread');
          return null;
        });
    }

    function newThread() {
      api.post('/chat/threads', {}, { signal: ctx.signal })
        .then(function(result) {
          if (!ctx.isCurrent() || unmounted) return;
          var thread = (result && result.thread) || null;
          if (!thread || !thread.id) return;
          threads.push(thread);
          selectThread(thread.id);
        })
        .catch(function(error) {
          if (!ctx.isCurrent() || unmounted) return;
          showHeaderError(error, 'Could not create a chat');
        });
    }

    function submitRename() {
      var thread = selectedThread();
      if (!thread || isHome(thread)) return;
      var title = String(renameInput.value == null ? '' : renameInput.value).trim();
      if (!title) {
        showHeaderError(null, 'A thread name is required');
        return;
      }
      renameOpen = false;
      patchThread(thread.id, { title: title }, function(updated) {
        if (updated) setText(titleEl, updated.title || thread.id);
      });
    }

    // Archive and Restore are one button. Archiving the open thread hides it
    // from the list (unless Show archived is on), so the view moves to Home
    // instead of leaving a thread on screen that no row stands for.
    function toggleArchive() {
      var thread = selectedThread();
      if (!thread || isHome(thread)) return;
      var archiving = !thread.archived;
      patchThread(thread.id, { archived: archiving }, function(updated) {
        if (archiving && updated && updated.archived && !showArchived) selectThread(HOME_ID);
      });
    }

    function togglePin() {
      var thread = selectedThread();
      if (!thread) return;
      patchThread(thread.id, { pinned: thread.pinned ? false : true });
    }

    newBtn.onclick = function() { newThread(); };
    archivedBox.onchange = function() {
      showArchived = !!archivedBox.checked;
      renderList();
    };
    drawerBtn.onclick = function() { root.classList.toggle('md-chat-list-open'); };
    searchToggle.onclick = function() { controls.toggleSearch(); };
    moreBtn.onclick = function() { controls.toggleActions(); };
    renameBtn.onclick = function() {
      var thread = selectedThread();
      if (!thread || isHome(thread)) return;
      renameOpen = true;
      renderHeader();
      // The inline input lives INSIDE the menu, so opening Rename keeps the
      // popover open until the edit is saved or cancelled.
      controls.setActionsOpen(true);
      if (typeof renameInput.focus === 'function') renameInput.focus();
    };
    // Pin/Archive are one-shot: the popover closes behind the action. Rename
    // keeps it open while the inline input (or Save) is showing.
    renameSaveBtn.onclick = function() {
      submitRename();
      if (!renameOpen) controls.setActionsOpen(false);
    };
    pinBtn.onclick = function() { togglePin(); controls.setActionsOpen(false); };
    archiveBtn.onclick = function() { toggleArchive(); controls.setActionsOpen(false); };
    renameInput.onkeydown = function(event) { onRenameKeydown(event, renameEdit); };

    if (isNarrowViewport()) root.className += ' md-chat-narrow';
    render();
    loadThreads();
    var initial = ctx.params && ctx.params.thread ? String(ctx.params.thread) : HOME_ID;
    selectThread(initial);

    return {
      unmount: function() {
        unmounted = true;
        listSeq += 1;
        selectionSeq += 1;
        controls.unbind();
        if (conversation && typeof conversation.unmount === 'function') conversation.unmount();
        conversation = null;
      },
    };
  }

  return {
    id: 'chat',
    title: 'Chat',
    mount: mount,
    // Pure helpers, exported for the unit tests and for any surface that has to
    // name a thread id it did not mint (the CTM review panel).
    classifyThreadId: classifyThreadId,
    sortThreads: sortThreads,
    groupKeyFor: groupKeyFor,
    HOME_ID: HOME_ID,
    LIST_QUERY: LIST_QUERY,
    GROUP_COLLAPSE_KEY: GROUP_COLLAPSE_KEY,
  };
});

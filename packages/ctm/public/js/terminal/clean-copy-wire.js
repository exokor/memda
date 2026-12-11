'use strict';

// Terminal clean copy -- the browser half.
//
// `public/js/terminal/clean-copy.js` is the pure module (strip / rejoin / source match); THIS file is
// the wiring that turns a Cmd+C over a live xterm into the reply's own text:
//
//   * Cmd+C: a CAPTURE-phase `copy` listener on the terminal container runs before xterm's own
//     textarea handler (`public/js/vendor/xterm-6.0.0-ctm.js` `copyHandler`, attached to xterm's inner
//     element), writes `text/plain` (+ `text/html` on the reply tier) and stops the event, so the vendored handler
//     never sees it. Ctrl+C (SIGINT) is untouched -- it is a keydown, not a copy.
//   * The copy must stay SYNCHRONOUS: the reply tier reads a per-session cache that is filled ahead of
//     time (`_fetchConversationPage`), and a cold cache simply falls through to the cleaned screen. Nothing rewrites
//     the clipboard after the event.
//   * Copy reply: a click, so it MAY await a fresh fetch. It writes both flavours through a
//     one-shot `copy` event + `document.execCommand('copy')` -- the synchronous path a real Cmd+C
//     takes -- and falls back to `CtmClientPlatform.copyText` (the one clipboard writer) when refused.
//   * The terminal context menu's clean-copy items and the toggle's "Copy reply" button are BUILT HERE
//     (`terminalCleanCopyMenuHtml` / `terminalCleanCopyMenuAction` / `terminalAppendCopyReplyButton`),
//     so the two big classic scripts that host the menu and the toggle stay line-for-line unchanged.
//
// Browser only (plain script, globals). No module.exports: the shipped page is a classic-script page,
// and the browser proof is `tests-e2e/terminal-clean-copy.test.js`.
(function initTerminalCleanCopyWire(root) {
  'use strict';

  const REPLY_CACHE_TTL_MS = 3000; // A cache older than this is refreshed on selection change
  const MAX_REPLIES = 40;          // Replies = `answer` entries, newest first, max 40
  const ROW_MATCH_MIN_CHARS = 4;   // One painted row is a much weaker anchor than a selection

  // Per-session state: the reply cache, the refresh in flight (the debounce, so the module owns
  // NO timer), the installed terminals, and the buffer row of the last right-click.
  const replyCache = new Map();      // sessionId -> { replies: Array<{key,text}>, fetchedAt }
  const refreshInFlight = new Map(); // sessionId -> Promise (dedupes refreshes)
  const installedTerms = new Map();  // sessionId -> Terminal
  const menuRowBySession = new Map(); // sessionId -> buffer row of the last contextmenu

  // ---------------------------------------------------------------------------------------------
  // Preference and the pure module
  // ---------------------------------------------------------------------------------------------

  function cleanCopyEnabled() {
    try {
      return root.localStorage.getItem('ctm.terminalCleanCopy') !== '0';
    } catch {
      /* expected: localStorage can be blocked (private mode, cross-origin iframe) -- ON by default */
      return true;
    }
  }

  function cleanCopyModule() {
    const mod = root.TerminalCleanCopy;
    return mod && typeof mod.cleanRows === 'function' ? mod : null;
  }

  function notify(message) {
    if (typeof root.showToast === 'function') {
      try {
        root.showToast(message);
      } catch {
        /* expected: the toast is decorative; a toast failure must never fail the copy */
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Reply cache -- filled by `_fetchConversationPage(sessionId, { fresh: true })`
  // ---------------------------------------------------------------------------------------------

  // `lib/conversation-page-v4.js` folds the stored rows into `turn.entries`; an `answer` entry carries
  // the reply's own text (`entry.text = parts.join('\n\n')`) and the stable keys of the rows it folded.
  function replyKeyOfEntry(entry) {
    if (Array.isArray(entry.stableKeys) && entry.stableKeys.length) return String(entry.stableKeys[0]);
    return String(entry.stableKey || '');
  }

  // Newest-first: turns and their entries are stored oldest-first, so both walks run backwards.
  function repliesFromPage(page) {
    const turns = page && Array.isArray(page.turns) ? page.turns : [];
    const replies = [];
    for (let t = turns.length - 1; t >= 0; t--) {
      const entries = turns[t] && Array.isArray(turns[t].entries) ? turns[t].entries : [];
      for (let e = entries.length - 1; e >= 0; e--) {
        const entry = entries[e];
        if (!entry || entry.kind !== 'answer' || typeof entry.text !== 'string' || !entry.text) continue;
        replies.push({ key: replyKeyOfEntry(entry), text: entry.text });
        if (replies.length >= MAX_REPLIES) return replies;
      }
    }
    return replies;
  }

  function terminalReplySource(sessionId) {
    return replyCache.get(sessionId) || { replies: [], fetchedAt: 0 };
  }

  function isFresh(source) {
    return !!source && Number.isFinite(source.fetchedAt) && (Date.now() - source.fetchedAt) < REPLY_CACHE_TTL_MS;
  }

  // Resolves the refreshed replies, or null when the fetch failed / the global is absent. Callers in
  // the copy EVENT never await this; the selection-change prefetch and the reply click do.
  function refreshReplySource(sessionId) {
    if (!sessionId || typeof root._fetchConversationPage !== 'function') return Promise.resolve(null);
    let pending;
    try {
      pending = root._fetchConversationPage(sessionId, { fresh: true });
    } catch {
      /* expected: a stubbed/misconfigured fetch global may throw synchronously; the cache stays cold */
      return Promise.resolve(null);
    }
    return Promise.resolve(pending).then((page) => {
      const replies = repliesFromPage(page);
      replyCache.set(sessionId, { replies, fetchedAt: Date.now() });
      return replies;
    }).catch(() => {
      /* expected: a failed conversation fetch leaves the cache cold, so copy falls back to the cleaned screen */
      return null;
    });
  }

  // No timer anywhere: a refresh is started when the cache is older than the TTL and none is
  // in flight -- the in-flight promise itself is the debounce, so a burst of selection events collapses
  // into one fetch without owning a timer (the module must own none).
  function refreshReplySourceOnce(sessionId) {
    const id = String(sessionId == null ? '' : sessionId);
    const inFlight = refreshInFlight.get(id);
    if (inFlight) return inFlight;
    const pending = refreshReplySource(id).then((replies) => {
      if (refreshInFlight.get(id) === pending) refreshInFlight.delete(id);
      return replies;
    });
    refreshInFlight.set(id, pending);
    return pending;
  }

  // Warm a session's reply cache when it becomes VIEWED (`activateTab`); same
  // single-flight + TTL as the selection prefetch, null when nothing to warm. Never throws.
  function terminalWarmReplySource(sessionId) {
    const id = String(sessionId == null ? '' : sessionId);
    if (!id || !installedTerms.has(id)) return null;
    if (!cleanCopyEnabled()) return null;
    if (isFresh(replyCache.get(id))) return null;
    return refreshReplySourceOnce(id);
  }

  // ---------------------------------------------------------------------------------------------
  // The cleaned screen -- CopyRows built from the painted buffer cells
  // ---------------------------------------------------------------------------------------------

  // One buffer row's cells for `x` in [from, to): the single reader both the cleaned screen (`selectionRows`) and the
  // right-click row lookup (`rowTextAt`) use, so neither ever needs a buffer-to-string helper.
  function cellsInRange(line, from, to) {
    const cells = [];
    for (let x = from; x < to; x++) {
      let ch = '';
      let width = 1;
      try {
        const cell = line ? line.getCell(x) : null;
        ch = cell ? cell.getChars() : '';
        width = cell ? cell.getWidth() : 1;
      } catch {
        /* expected: a row index past the buffer (a trim between paint and read) reads as blank */
        ch = '';
        width = 1;
      }
      if (width === 0) cells.push({ ch: '', width: 0 }); // trailing half of the preceding wide glyph
      else cells.push({ ch: ch === '' ? ' ' : ch, width: width >= 2 ? 2 : 1 });
    }
    return cells;
  }

  // `term.getSelectionPosition()` is 0-based in the vendored xterm (SelectionService stores the mouse
  // buffer coordinates after its own `--`; `runtime-12.js:264` slices row text with them and feeds them
  // straight back to `term.select`) and its `end.x` is the column AFTER the last selected cell
  // (SelectionModel `finalSelectionEnd` = `start[0] + length`). The public `IBuffer` carries no `cols`,
  // so the width comes from `term.cols`.
  function selectionRows(term) {
    const mod = cleanCopyModule();
    const buffer = term && term.buffer ? term.buffer.active : null;
    if (!mod || !buffer) return [];
    let pos = null;
    try {
      pos = typeof term.getSelectionPosition === 'function' ? term.getSelectionPosition() : null;
    } catch {
      /* expected: a terminal being disposed mid-copy has no selection position; fall back to "as shown" */
      pos = null;
    }
    if (!pos || !pos.start || !pos.end) return [];
    const cols = Number(buffer.cols || term.cols || 0);
    const startY = Number(pos.start.y);
    const endY = Number(pos.end.y);
    const startX = Number(pos.start.x);
    const endX = Number(pos.end.x);
    const rows = [];
    for (let y = startY; y <= endY; y++) {
      const line = buffer.getLine(y);
      const cells = [];
      // The first row of the selection blanked out before its start, the last cut after its end, so
      // `cleanRows` sees the selection and never the row margins.
      if (y === startY) for (let x = 0; x < startX; x++) cells.push({ ch: ' ', width: 1 });
      for (const cell of cellsInRange(line, y === startY ? startX : 0, y === endY ? endX : cols)) cells.push(cell);
      rows.push({ cells });
    }
    return rows;
  }

  // Block (alt/column) selection is not a set of whole rows, so it is copied as shown -- the same
  // "copy as shown" tier the menu offers explicitly. xterm keeps the mode private; probe defensively.
  function isColumnSelection(term) {
    try {
      const service = term && term._core ? term._core._selectionService : null;
      if (!service) return false;
      if (Number(service._activeSelectionMode) === 3) return true;
      return !!(service._model && service._model.columnSelectMode === true);
    } catch {
      /* expected: xterm's private selection internals may be absent after an upgrade; row mode assumed */
      return false;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Flavours and the shared text computation
  // ---------------------------------------------------------------------------------------------

  function markdownHtml(markdown) {
    try {
      const marked = root.marked;
      const purify = root.DOMPurify;
      if (!marked || typeof marked.parse !== 'function') return null;
      if (!purify || typeof purify.sanitize !== 'function') return null;
      return purify.sanitize(marked.parse(markdown, { breaks: true, gfm: true }));
    } catch {
      /* expected: a malformed reply must not break the copy -- the plain flavour is still written */
      return null;
    }
  }

  function selectionOf(term) {
    try {
      return typeof term.getSelection === 'function' ? String(term.getSelection() || '') : '';
    } catch {
      /* expected: a disposed terminal has no selection; an empty copy is the honest answer */
      return '';
    }
  }

  // ---------------------------------------------------------------------------------------------
  // The copy path. Deliberately ONE nested group: this file is at its
  // function-size ceiling, and a group costs `initTerminalCleanCopyWire`'s own-line budget one line.
  // ---------------------------------------------------------------------------------------------
  function createCopyPath() {
    // The three copy tiers: the reply's own span -> the cleaned screen -> "as shown".
    // `markdown` is the raw reply span (null on any other tier); the context menu's "Copy as Markdown"
    // writes it verbatim, and nothing else reads it.
    //
    // The ladder itself, over CopyRows the CALLER built. `runs` is one array of
    // CopyRows per copy run -- a cross-seam copy is several runs, split at the seam rows the copy walk
    // dropped, so the cleaned screen's greedy-wrap rejoin can never join a transcript row to a live row across the
    // divider. The live-Terminal path below is exactly ONE run, which is what this function did
    // before this change: same tiers, same order, same fallbacks.
    // `flavour` is 'clean' | 'shown' | 'markdown'; 'shown' skips both tiers (the rows' own text), and
    // 'markdown' writes the raw reply span in place of its plain form (falling through to the cleaned screen on no hit).
    // `edge` is the LAST column the terminal can paint, passed by a live caller so the cleaned screen's
    // greedy-wrap rejoin measures against the real pane width. Its default (the widest row in the run)
    // is right for a run the caller cannot measure -- a seam run -- but WRONG for short real lines: the
    // widest-of-selection default is narrower than the pane, so `cd /tmp` and `ls` rejoin to one line.
    // Omitted (`undefined`) keeps the widest-of-selection default byte for byte.
    function fromRows(plainText, runs, sessionId, flavour, edge) {
    const text = String(plainText == null ? '' : plainText);
    const shown = { text, html: null, tier: 'shown', markdown: null };
    if (flavour === 'shown') return shown;
    const mod = cleanCopyModule();
    if (!mod) return shown;
    if (text) {
      const { replies } = terminalReplySource(sessionId);
      if (replies.length) {
        const hit = mod.matchSource(text, replies);
        if (hit) {
          const reply = replies.find((candidate) => candidate.key === hit.key);
          if (reply) {
            const markdown = reply.text.slice(hit.start, hit.end);
            return {
              text: flavour === 'markdown' ? markdown : mod.markdownToPlain(markdown).trim(),
              html: markdownHtml(markdown),
              tier: 'source',
              markdown,
            };
          }
        }
      }
    }
    const groups = Array.isArray(runs) ? runs.filter((rows) => Array.isArray(rows) && rows.length) : [];
    if (!groups.length) return shown;
    const rowOpts = Number.isFinite(edge) ? { edge } : undefined;
    return { text: groups.map((rows) => mod.cleanRows(rows, rowOpts)).join('\n'), html: null, tier: 'screen', markdown: null };
  }

    // The live-Terminal path: exactly one run of the selection's own rows, the same call this file made
    // before this change. Column selections stay "as shown"; a missing pure module keeps today's raw text.
    // The run's edge is the real pane width (`term.cols - 1`) when the terminal reports one,
    // so the cleaned screen rejoins only rows that BOTH the wrap test and the pane width call one line.
    function textOfTerm(term, sessionId) {
      const shown = { text: selectionOf(term), html: null, tier: 'shown', markdown: null };
      if (!cleanCopyModule()) return shown;
      if (isColumnSelection(term)) return shown;
      const rows = selectionRows(term);
      const cols = Number(term && term.cols);
      const edge = Number.isInteger(cols) && cols > 0 ? cols - 1 : undefined;
      return fromRows(shown.text, rows.length ? [rows] : [], sessionId, 'clean', edge);
    }

    // The reader's cross-seam selection, when its controller is mounted. Every read of the
    // mounted wire is guarded and lazy: a missing OR a broken `SeamSelectionWire` must leave today's
    // live-Terminal behaviour byte for byte, exactly as if the reader were closed.
    function mountedWire() {
      const wire = root.SeamSelectionWire;
      return wire && typeof wire.hasSelection === 'function' ? wire : null;
    }

    function hasSeam(sessionId) {
      const wire = mountedWire();
      if (!wire) return false;
      try {
        return wire.hasSelection(sessionId) === true;
      } catch {
        /* expected: a half-torn-down controller -- the copy falls back to today's live-Terminal path */
        return false;
      }
    }

    // The synchronous flavour of the seam copy, or null when the wire is absent/broken (the caller then
    // keeps today's path). `flavour` is the ctm.terminalCleanCopy pref (OFF -> 'shown').
    function seamText(sessionId, flavour) {
      const wire = mountedWire();
      if (!wire || typeof wire.copyTextSync !== 'function') return null;
      try {
        return wire.copyTextSync(sessionId, flavour) || null;
      } catch {
        /* expected: a broken controller must never break the copy event -- the caller keeps today's path */
        return null;
      }
    }

    // The async path (a click, or a pending copy event). Never awaited inside the copy EVENT.
    function seamAsync(sessionId, flavour) {
      const wire = mountedWire();
      if (!wire || typeof wire.copyAsync !== 'function') return Promise.resolve({ ok: false, reason: 'no-wire' });
      try {
        return Promise.resolve(wire.copyAsync(sessionId, flavour)).catch(() => {
          /* expected: a refusal is reported, not thrown -- the menu click has no caller to hand it to */
          return { ok: false, reason: 'seam' };
        });
      } catch {
        /* expected: a synchronous throw from a torn-down controller reads as a refusal */
        return Promise.resolve({ ok: false, reason: 'seam' });
      }
    }

    // The pref still applies to a seam copy -- OFF means the 'shown' flavour.
    function seamFlavour() { return cleanCopyEnabled() ? 'clean' : 'shown'; }

    function seamCleanCopy(sessionId) { return hasSeam(sessionId) ? seamText(sessionId, seamFlavour()) : null; }

    // The seam branch owns the event -- it writes both flavours itself and stops the event so
    // neither xterm's handler nor this module's own live-Terminal path can overwrite it.
    function stopEvent(event) {
      if (!event) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
    }

    // ---------------------------------------------------------------------------------------------
    // The keyboard shortcut goes through the ONE ladder above.
    // This is the same nested group the comment on `createCopyPath` describes: the three functions cost
    // `initTerminalCleanCopyWire`'s own-line budget nothing (they are hidden inside this factory), and
    // the two globals they back are exported from here, beside the ladder they reuse.
    // ---------------------------------------------------------------------------------------------

    // The guarded `term.hasSelection()` read -- a disposed (or null) terminal reads as "no
    // selection" rather than throwing. One reader for the shortcut, the `copy` event, and the menus.
    function liveHasSelection(term) {
      try {
        return !!(typeof term.hasSelection === 'function' && term.hasSelection());
      } catch {
        /* expected: a disposed terminal cannot hold a selection; the caller treats it as none */
        return false;
      }
    }

    // True when there is something to copy: a CTM seam selection OR a live xterm selection for
    // sessionId. Never throws. A seam selection counts, so Ctrl+C over a CTM-owned drag is a copy.
    function hasAny(term, sessionId) {
      if (hasSeam(String(sessionId == null ? '' : sessionId))) return true;
      return liveHasSelection(term);
    }

    // The keyboard copy, the SAME ladder the `copy` event runs. Returns true when it handled
    // the gesture (there was a selection), false otherwise (the caller then lets Ctrl+C reach SIGINT as
    // today). Never throws.
    //   seam selection            -> seamAsync(id, seamFlavour())            (the seam wire owns the write)
    //   pref OFF                  -> CtmClientPlatform.copyText(sel)         (byte for byte today)
    //   otherwise                 -> writeClipboard(text, html)              (not awaited by the caller)
    function shortcut(term, sessionId) {
      const id = String(sessionId == null ? '' : sessionId);
      if (hasSeam(id)) {
        seamAsync(id, seamFlavour());
        return true;
      }
      if (!liveHasSelection(term)) return false;
      if (!cleanCopyEnabled()) {
        CtmClientPlatform.copyText(term.getSelection());
        return true;
      }
      const result = textOfTerm(term, id);
      writeClipboard(result.text, result.html).catch(() => {
        /* expected: the async writer reports its own failure; the shortcut has no caller to hand it to */
      });
      return true;
    }

    // The two globals index.html's keyboard handlers call, assigned HERE so the file
    // stays inside `initTerminalCleanCopyWire`'s own-line budget. They mirror today's raw path exactly
    // when absent, so an older page against a newer wire is unchanged.
    root.terminalHasCopySelection = hasAny;
    root.terminalCopySelectionShortcut = shortcut;

    return { fromRows, textOfTerm, hasSeam, seamText, seamAsync, seamFlavour, seamCleanCopy, stopEvent, liveHasSelection, hasAny, shortcut };
  }
  const copy = createCopyPath();

  // ---------------------------------------------------------------------------------------------
  // Cmd+C -- install / uninstall
  // ---------------------------------------------------------------------------------------------

  function installTerminalCleanCopy(term, container, sessionId) {
    if (!term || !container || typeof container.addEventListener !== 'function') return function noop() {};
    const id = String(sessionId == null ? '' : sessionId);
    installedTerms.set(id, term);
    // Warm the cache at install ONLY for the VIEWED session. A sessions-list render or a
    // reconnect installs one terminal per warm-live session, and an ungated warm here was one
    // `_fetchConversationPage({ fresh: true })` per session, filling Chrome's
    // connection pool and starving the identity check. Only the viewed pane can hold a selection, and
    // every other consumer self-refreshes: on activation, on selection change (:405), or inside
    // `terminalCopyReply` (:578) -- so no session loses the reply tier.
    const viewed = String(root.CTMViewedSessionId || '');
    if (viewed && viewed === id && !isFresh(replyCache.get(id))) refreshReplySourceOnce(id);

    const onCopy = (event) => {
      // A CTM seam selection is the one source, pref or not -- a band-only selection
      // (the drag that never reached the live pane) would otherwise copy the divider or nothing at all.
      // OFF still means "copy as shown", never "let xterm copy the divider verbatim".
      if (copy.hasSeam(id)) {
        const flavour = copy.seamFlavour();
        const seamResult = copy.seamText(id, flavour);
        if (seamResult) {
          copy.stopEvent(event);
          if (seamResult.pending) { copy.seamAsync(id, flavour); return; } // Load, then copy
          if (event && event.clipboardData) {
            event.clipboardData.setData('text/plain', seamResult.text);
            if (seamResult.html != null) event.clipboardData.setData('text/html', seamResult.html);
          }
          return;
        }
      }
      if (!cleanCopyEnabled()) return; // OFF: xterm's own handler runs, byte for byte as today
      // The one guarded `hasSelection` read (shared with the keyboard shortcut and the menus).
      if (!copy.liveHasSelection(term) || !event || !event.clipboardData) return;
      const result = copy.textOfTerm(term, id); // synchronous: no await, by contract
      event.clipboardData.setData('text/plain', result.text);
      if (result.html != null) event.clipboardData.setData('text/html', result.html);
      event.preventDefault();
      event.stopPropagation();
    };
    container.addEventListener('copy', onCopy, true);

    // Prefetch: refresh behind the user, never inside the copy event, and never on a timer.
    const onSelectionChange = () => {
      if (!cleanCopyEnabled()) return;
      if (isFresh(replyCache.get(id))) return;
      refreshReplySourceOnce(id);
    };
    let subscription = null;
    try {
      if (typeof term.onSelectionChange === 'function') subscription = term.onSelectionChange(onSelectionChange);
    } catch {
      /* expected: a terminal that cannot register the listener still copies (the reply tier falls back to the cleaned screen) */
      subscription = null;
    }

    return function uninstall() {
      container.removeEventListener('copy', onCopy, true);
      if (subscription && typeof subscription.dispose === 'function') subscription.dispose();
      subscription = null;
      if (installedTerms.get(id) === term) installedTerms.delete(id);
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Copy reply: the reply under a click, and the writes that carry it
  // ---------------------------------------------------------------------------------------------

  // One painted buffer row as the pure module reads a row: its cells, so the match runs on the same
  // text a selection of that row would produce (no buffer-to-string helper, no row margin).
  function rowTextAt(sessionId, row) {
    const mod = cleanCopyModule();
    const term = installedTerms.get(String(sessionId == null ? '' : sessionId));
    if (!mod || !term || !Number.isInteger(row) || row < 0) return '';
    const buffer = term.buffer && term.buffer.active ? term.buffer.active : null;
    if (!buffer) return '';
    const cols = Number(buffer.cols || term.cols || 0);
    let line = null;
    try {
      line = buffer.getLine(row);
    } catch {
      /* expected: a row past the buffer (a trim between paint and click) simply matches nothing */
      return '';
    }
    if (!line) return '';
    return mod.cleanRows([{ cells: cellsInRange(line, 0, cols) }]);
  }

  // The reply whose source holds this painted row, or null (a tool-output row, a cold cache, a row
  // outside every reply). Synchronous, so the context menu can DISABLE the item.
  function terminalReplyForRow(sessionId, row) {
    const mod = cleanCopyModule();
    if (!mod) return null;
    const text = rowTextAt(sessionId, row);
    if (!text) return null;
    const { replies } = terminalReplySource(sessionId);
    if (!replies.length) return null;
    const hit = mod.matchSource(text, replies, { minChars: ROW_MATCH_MIN_CHARS });
    if (!hit) return null;
    return replies.find((candidate) => candidate.key === hit.key) || null;
  }

  // The buffer row under a right-click: the click forwarder's own cell math (the renderer's cell size
  // plus the screen element's rect), read off the terminal's element so this module needs no container.
  function bufferRowUnderEvent(term, event) {
    try {
      const viewportY = term && term.buffer && term.buffer.active ? Number(term.buffer.active.viewportY) || 0 : 0;
      const el = term && term.element ? (term.element.querySelector('.xterm-screen') || term.element) : null;
      const cell = term && term._core && term._core._renderService ? term._core._renderService.dimensions.css.cell : null;
      const height = cell && Number(cell.height) ? Number(cell.height) : 0;
      if (!el || !event || !(height > 0)) return viewportY;
      const rect = el.getBoundingClientRect();
      return viewportY + Math.max(0, Math.floor((event.clientY - rect.top) / height));
    } catch {
      /* expected: a terminal mid-dispose has no renderer; the top visible row is the honest fallback */
      return 0;
    }
  }

  // The menu items this feature owns, in place of the plain `Copy` item the menu has always had. The
  // click row is remembered here because the click handler only gets the action.
  function terminalCleanCopyMenuEntries(term, sessionId, event) {
    const id = String(sessionId == null ? '' : sessionId);
    const row = bufferRowUnderEvent(term, event);
    menuRowBySession.set(id, row);
    // A CTM seam selection counts as a selection here too, so a band-only drag
    // enables Copy exactly as a live-Terminal selection does.
    const hasSel = copy.liveHasSelection(term) || copy.hasSeam(id);
    const cleanCopy = hasSel ? (copy.seamCleanCopy(id) || copy.textOfTerm(term, id)) : null;
    const replyRow = typeof terminalReplyForRow === 'function' ? terminalReplyForRow(id, row) : null;
    return [
      { action: 'copy', label: 'Copy', enabled: hasSel },
      { action: 'copy-as-shown', label: 'Copy as shown', enabled: hasSel },
      { action: 'copy-as-markdown', label: 'Copy as Markdown', enabled: !!(cleanCopy && cleanCopy.tier === 'source') },
      { action: 'copy-reply', label: 'Copy this reply', enabled: !!replyRow },
    ];
  }

  function menuEntryHtml(entry) {
    return `<div class="term-ctx-item${entry.enabled ? '' : ' disabled'}" data-action="${entry.action}">${entry.label}</div>`;
  }

  function terminalCleanCopyMenuHtml(term, sessionId, event) {
    return terminalCleanCopyMenuEntries(term, sessionId, event).map(menuEntryHtml).join('');
  }

  // The WHOLE terminal context menu, in order. With a selection the clean-copy items
  // lead exactly as before; with none every copy item is disabled, so Paste leads instead, where the
  // pointer already is.
  function terminalContextMenuItems(term, sessionId, event) {
    const cleanCopy = terminalCleanCopyMenuEntries(term, sessionId, event);
    const paste = { action: 'paste', label: 'Paste', enabled: true };
    const tail = [
      { action: 'select-all', label: 'Select All', enabled: true },
      paste,
      { action: 'copy-image-paths', label: 'Copy Image Paths', enabled: true },
      { action: 'copy-image-urls', label: 'Copy Image URLs', enabled: true },
    ];
    const hasSel = copy.liveHasSelection(term) || copy.hasSeam(String(sessionId == null ? '' : sessionId));
    return hasSel ? cleanCopy.concat(tail) : [paste].concat(cleanCopy, tail.filter((entry) => entry !== paste));
  }

  function terminalContextMenuHtml(term, sessionId, event) {
    return terminalContextMenuItems(term, sessionId, event).map(menuEntryHtml).join('');
  }

  function writePlain(text) {
    // The one clipboard writer -- copyText owns the async Clipboard API then the
    // hidden-textarea execCommand path, so the terminal Copy / Copy as shown / Copy this reply items
    // work on a plain-http origin too. Propagates copyText's {ok}; callers still ignore it.
    return CtmClientPlatform.copyText(String(text == null ? '' : text));
  }

  // The rich write: a one-shot capture `copy` listener fills BOTH flavours, then
  // `document.execCommand('copy')` runs it -- the synchronous path a real Cmd+C takes, and the one
  // that can offer `text/html` without the async Clipboard API.
  async function writeClipboard(plain, html) {
    const doc = root.document;
    if (doc && typeof doc.execCommand === 'function') {
      let copied = false;
      const onCopy = (event) => {
        if (!event || !event.clipboardData) return;
        try {
          event.clipboardData.setData('text/plain', plain);
          if (html != null) event.clipboardData.setData('text/html', html);
          event.preventDefault();
          // The event may target a focused terminal; stop it here so that pane's own clean-copy
          // listener (or xterm's handler) cannot overwrite the reply with the pane's selection.
          event.stopImmediatePropagation();
          copied = true;
        } catch {
          /* expected: a blocked DataTransfer keeps `copied` false, so the plain fallback runs */
        }
      };
      doc.addEventListener('copy', onCopy, true);
      let ok = false;
      try {
        ok = !!doc.execCommand('copy');
      } catch {
        /* expected: execCommand is unsupported/blocked here -- the plain fallback runs */
        ok = false;
      } finally {
        doc.removeEventListener('copy', onCopy, true);
      }
      if (ok && copied) return true;
    }
    // The async API then a hidden-textarea execCommand, in the one
    // writer — so an http origin copies here too. The html `copy`-event path above stays first.
    const result = await CtmClientPlatform.copyText(plain);
    return !!(result && result.ok);
  }

  // A click, not a copy event: awaiting a fresh page here is allowed. A warm cache is used as-is
  // and refreshed behind the click; only an empty cache waits, and only for one short fetch.
  async function terminalCopyReply(sessionId, options) {
    const opts = options || {};
    const id = String(sessionId == null ? '' : sessionId);
    let source = terminalReplySource(id);
    if (!source.replies.length) {
      await refreshReplySourceOnce(id);
      source = terminalReplySource(id);
    } else if (!isFresh(source)) {
      refreshReplySourceOnce(id);
    }
    const reply = Number.isInteger(opts.row)
      ? terminalReplyForRow(id, opts.row)
      : (source.replies.length ? source.replies[0] : null);
    if (!reply) {
      notify('No reply found to copy');
      return false;
    }
    const mod = cleanCopyModule();
    const plain = String(mod ? mod.markdownToPlain(reply.text) : reply.text).trim();
    const html = markdownHtml(reply.text);
    const written = await writeClipboard(plain, html);
    notify(written ? `Copied reply (${plain.split('\n').length} lines)` : 'Could not copy the reply');
    return written;
  }

  // The clean-copy actions, owned here so the menu's else-if chain stays as it was.
  // Returns true for the four actions this module owns (handled, including a disabled no-op) and false
  // for every other action, which the caller's own chain then handles.
  function terminalCleanCopyMenuAction(action, term, sessionId) {
    const id = String(sessionId == null ? '' : sessionId);
    const seamSel = copy.hasSeam(id);
    const hasSel = copy.liveHasSelection(term) || seamSel;
    if (action === 'copy') {
      // A seam selection copies through the seam path (a click MAY await the pages it needs).
      if (seamSel) copy.seamAsync(id, copy.seamFlavour());
      else if (hasSel) {
        const result = copy.textOfTerm(term, id);
        writePlain(result ? result.text : selectionOf(term));
      }
      return true;
    }
    if (action === 'copy-as-shown') {
      if (seamSel) copy.seamAsync(id, 'shown');
      else if (hasSel) writePlain(selectionOf(term));
      return true;
    }
    if (action === 'copy-as-markdown') {
      if (seamSel) { copy.seamAsync(id, 'markdown'); return true; }
      const result = copy.textOfTerm(term, id);
      if (result && result.tier === 'source' && result.markdown != null) writePlain(result.markdown);
      return true;
    }
    if (action === 'copy-reply') {
      if (typeof terminalCopyReply === 'function') terminalCopyReply(id, { row: menuRowBySession.get(id) });
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------------------------
  // The toggle's "Copy reply" button
  // ---------------------------------------------------------------------------------------------

  // Claude and Codex keep replies in the transcript the button copies from. A session whose agent has
  // not resolved yet (a restore-time classification) keeps the button rather than losing it;
  // `terminalCopyReply` answers "No reply found to copy" when there is nothing to copy.
  function copyReplyAgentType(sessionId) {
    let session = {};
    try {
      if (typeof root._agentSessionRecord === 'function') session = root._agentSessionRecord(sessionId) || {};
      else if (root.state && root.state.sessions && typeof root.state.sessions.get === 'function') session = root.state.sessions.get(sessionId) || {};
    } catch {
      /* expected: the session map is not readable yet -- an unknown agent keeps the button */
      session = {};
    }
    const meta = session.meta || {};
    const caps = typeof root._ctmAgentCapsForSession === 'function'
      ? root._ctmAgentCapsForSession(sessionId)
      : (meta.agentCapabilities || meta.agent_capabilities || {});
    const raw = meta.agentType || meta.agent_type || (caps && caps.agentType) || '';
    if (!raw) return '';
    return typeof root._clientNormalizeAgentType === 'function'
      ? (root._clientNormalizeAgentType(raw) || '')
      : String(raw).toLowerCase();
  }

  // A plain <button> in the toggle's tab order with an accessible name -- deliberately NOT role="tab",
  // so the toggle's own arrow-key/Enter handling (which queries [role="tab"]) is untouched.
  function terminalAppendCopyReplyButton(toggle, sessionId) {
    if (!toggle || typeof toggle.appendChild !== 'function' || !root.document) return null;
    const agent = copyReplyAgentType(sessionId);
    if (agent && agent !== 'claude' && agent !== 'codex') return null; // only the agents we can read replies from
    const btn = root.document.createElement('button');
    btn.type = 'button';
    btn.className = 'stream-view-btn copy-reply-btn';
    btn.title = 'Copy the latest reply';
    btn.setAttribute('aria-label', 'Copy reply');
    btn.innerHTML = '<span class="stream-view-icon" aria-hidden="true">⧉</span><span class="stream-view-label">Copy reply</span>';
    const id = String(sessionId == null ? '' : sessionId);
    btn.onclick = () => {
      if (typeof terminalCopyReply === 'function') terminalCopyReply(id);
    };
    toggle.appendChild(btn);
    return btn;
  }

  root.installTerminalCleanCopy = installTerminalCleanCopy;
  root.terminalCleanCopyText = copy.textOfTerm;
  root.terminalCopyReply = terminalCopyReply;
  root.terminalReplySource = terminalReplySource;         // `replySource`: the copy-time cache
  root.terminalWarmReplySource = terminalWarmReplySource; // Warm a session when it becomes viewed
  root.terminalReplyForRow = terminalReplyForRow;         // Enable/disable "Copy this reply"
  root.terminalCleanCopyMenuHtml = terminalCleanCopyMenuHtml;     // The menu items (index.html)
  root.terminalContextMenuItems = terminalContextMenuItems;       // The whole menu, in order (index.html)
  root.terminalContextMenuHtml = terminalContextMenuHtml;         // The whole menu, rendered (index.html)
  root.terminalCleanCopyMenuAction = terminalCleanCopyMenuAction; // The four clean-copy actions
  // The three pieces the reader's cross-seam copy walk needs, so the clipboard logic
  // (tiers, the one cell reader, the one rich writer) stays in ONE file.
  root.terminalCleanCopyFromRows = copy.fromRows;       // The reply tier -> the cleaned screen -> "as shown" over runs the caller built
  root.terminalCellsInRange = cellsInRange;             // one buffer row's cells for [from, to)
  root.terminalWriteClipboard = writeClipboard;         // The async write (execCommand, then copyText)
  root.terminalAppendCopyReplyButton = terminalAppendCopyReplyButton; // The toggle button
})(typeof globalThis !== 'undefined' ? globalThis : this);

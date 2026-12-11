'use strict';

/*
 * review-comments-rail.js — a right-hand index of every comment on the
 * current review — open comments on the active file first (by line), then every other file's
 * comments grouped by path. It is an INDEX, not a replacement for the inline cards in the
 * diff/File pane (those are untouched); clicking a row scrolls the center pane to that anchor.
 *
 * Same ctx-injection shape as review-pane.js/review-file-comments.js. reviews.js calls
 * `render(ctx)` at every point it already re-renders comments (renderCurrentReviewSurface,
 * renderFooter's callers, review-file-comments.js's save/resolve/reopen/delete paths).
 */
(function initReviewCommentsRail(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReviewCommentsRail = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildReviewCommentsRail() {
  const MIN_WIDTH = 220;
  const MAX_WIDTH = 560;
  const OPEN_KEY = 'ctm.review.railOpen';

  // --- pure core (node-unit-testable) -----------------------------------------------------

  // Active file's comments first (by line), then every other file's, grouped by path
  // (alphabetical) and by line within each group.
  function orderComments(comments, activeFile) {
    const list = Array.isArray(comments) ? comments.slice() : [];
    const active = list.filter((c) => c.file_path === activeFile).sort((a, b) => (a.line_start || 0) - (b.line_start || 0));
    const others = list.filter((c) => c.file_path !== activeFile).sort((a, b) => {
      if (a.file_path !== b.file_path) return String(a.file_path).localeCompare(String(b.file_path));
      return (a.line_start || 0) - (b.line_start || 0);
    });
    return active.concat(others);
  }

  let _lastActiveScrolled = null;

  // --- DOM -------------------------------------------------------------------------------

  function _isStale(ctx, comment, isActiveFile) {
    return ctx.docIsStale ? ctx.docIsStale(comment) : isActiveFile && window.ReviewFileComments && window.ReviewFileComments.isStale(comment, ctx.crState.fileBlob);
  }

  // The one place the toggle button's label is decided: open-comment count, plus a warning
  // when any comment's anchor is stale.
  function _toggleState(ctx) {
    const comments = ctx.crState.comments || [];
    const open = comments.filter((c) => c.status === 'open').length;
    const stale = comments.some((c) => _isStale(ctx, c, c.file_path === ctx.crState.activeFile));
    const el = _railEl();
    const collapsed = el && el._commentsRailMounted ? el.classList.contains('cr-rail-collapsed') : !isOpen();
    return { text: `\u{1F4AC} ${open || 'Comments'}${stale ? ' \u26A0' : ''}`, stale, collapsed };
  }

  function _railEl() { return document.getElementById('cr-comments-rail'); }

  function isOpen() {
    try { return localStorage.getItem(OPEN_KEY) === '1'; } catch (_) { return false; /* expected: storage blocked */ }
  }

  function toggleButtonHtml(ctx) {
    const { text, stale, collapsed } = _toggleState(ctx);
    return `<button class="cr-btn${stale ? ' has-stale' : ''}${collapsed ? '' : ' active'}" id="cr-rail-toggle-btn" aria-controls="cr-comments-rail" aria-expanded="${collapsed ? 'false' : 'true'}" title="Comments (C)" onclick="ReviewCommentsRail.toggleCollapsed()">${text}</button>`;
  }

  // Refresh the label/classes in place so the element (and any focus on it) survives.
  function _refreshToggleButton(ctx) {
    const btn = document.getElementById('cr-rail-toggle-btn');
    if (!btn) return;
    const { text, stale } = _toggleState(ctx);
    btn.textContent = text;
    btn.classList.toggle('has-stale', stale);
  }

  function _rowHtml(ctx, comment, isActiveFile) {
    const severity = ctx.normalizeReviewSeverity(comment.severity);
    const stale = _isStale(ctx, comment, isActiveFile);
    const firstLine = String(comment.body || '').split('\n')[0].slice(0, 90);
    const docLabel = ctx.docRowLabel ? ctx.docRowLabel(comment) : null;
    const loc = docLabel != null ? docLabel : `${ctx.basename(comment.file_path)}:${comment.line_start}`;
    const canReattach = ctx.docCanReattach && ctx.docCanReattach(comment);
    return `<div class="cr-rail-comment ${stale ? 'cr-comment-stale' : ''} ${comment.status === 'resolved' ? 'resolved' : ''} ${ctx.crState.activeCommentId === comment.id ? 'active' : ''}" data-comment-id="${comment.id}">
      <div class="cr-rail-comment-head">
        <span class="cr-comment-severity ${severity}">${ctx.escHtml(severity)}</span>
        <span class="cr-rail-comment-loc">${ctx.escHtml(loc)}</span>
        ${stale ? `<span class="cr-comment-stale-badge">${ctx.docIsStale ? 'stale \u2014 target not found' : 'stale (file changed)'}</span>` : ''}
      </div>
      <div class="cr-rail-comment-body">${ctx.escHtml(firstLine)}</div>
      <div class="cr-rail-comment-actions">
        ${comment.status === 'open'
          ? `<button class="cr-rail-resolve" data-action="resolve" data-id="${comment.id}">Resolve</button>`
          : `<button data-action="reopen" data-id="${comment.id}">Reopen</button>`}
        ${canReattach ? `<button data-action="reattach" data-id="${comment.id}">Re-attach</button>` : ''}
        <button data-action="delete" data-id="${comment.id}">Delete</button>
      </div>
    </div>`;
  }

  function _scrollToComment(ctx, comment) {
    if (ctx.docScrollTo && ctx.docScrollTo(comment) !== undefined) return;
    if (comment.file_path !== ctx.crState.activeFile) { ctx.openTreeFile(comment.file_path, 'file'); return; }
    if (ctx.crState.pane === 'file') {
      ctx.crState.sourceLine = comment.line_start;
      ctx.renderSourceView();
      return;
    }
    const row = document.querySelector(`tr.cr-diff-line[data-file="${CSS.escape(comment.file_path)}"][data-line="${comment.line_start}"]`);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('cr-flash');
      // No recovery timer — the CSS animation
      // (`cr-flash-fade`, public/css/reviews.css) is the single source of truth for how
      // long the flash lasts; `animationend` (bubbles up from the `td`s it's set on) is
      // what actually removes the class, once, whichever `td` fires it first.
      row.addEventListener('animationend', () => row.classList.remove('cr-flash'), { once: true });
    }
  }

  function render(ctx) {
    const el = document.getElementById('cr-comments-rail');
    mount(el); // idempotent; doc reviews have no tree pane to mount it
    _refreshToggleButton(ctx);
    if (!el) return;
    const ordered = orderComments(ctx.crState.comments, ctx.crState.activeFile);
    if (!ordered.length) {
      el.innerHTML = '<div class="cr-rail-empty">No comments yet</div>';
      return;
    }
    el.innerHTML = ordered.map((c) => _rowHtml(ctx, c, c.file_path === ctx.crState.activeFile)).join('');
    el.querySelectorAll('.cr-rail-comment').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-action]')) return;
        const id = Number(row.dataset.commentId);
        const comment = ctx.crState.comments.find((c) => c.id === id);
        if (comment) _scrollToComment(ctx, comment);
      });
      if (ctx.docHover) {
        row.addEventListener('mouseenter', () => ctx.docHover(Number(row.dataset.commentId)));
        row.addEventListener('mouseleave', () => ctx.docHover(null));
      }
    });
    el.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = Number(btn.dataset.id);
        const action = btn.dataset.action;
        if (action === 'resolve' && window.CR) window.CR.resolveComment(id);
        else if (action === 'reopen' && window.CR) window.CR.reopenComment(id);
        else if (action === 'delete' && window.CR) window.CR.deleteComment(id);
        else if (action === 'reattach' && ctx.docReattach) { ctx.docReattach(id); btn.closest('.cr-rail-comment').classList.add('reattaching'); }
      });
    });
    const active = el.querySelector('.cr-rail-comment.active');
    const activeId = active ? active.dataset.commentId : null;
    if (activeId !== _lastActiveScrolled) { _lastActiveScrolled = activeId; if (active) active.scrollIntoView({ block: 'nearest' }); }
  }

  function setCollapsed(collapsed, { persist = true } = {}) {
    const el = _railEl();
    const handle = document.getElementById('cr-comments-resize-handle');
    if (el) el.classList.toggle('cr-rail-collapsed', collapsed);
    if (handle) handle.classList.toggle('cr-rail-collapsed', collapsed);
    const btn = document.getElementById('cr-rail-toggle-btn');
    if (btn) { btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true'); btn.classList.toggle('active', !collapsed); }
    if (persist) {
      try { localStorage.setItem(OPEN_KEY, collapsed ? '0' : '1'); } catch (_) { /* expected: storage blocked; the toggle still works in-session */ }
    }
    if (!collapsed && el) {
      const active = el.querySelector('.cr-rail-comment.active');
      if (active) active.scrollIntoView({ block: 'nearest' });
    }
  }

  function toggleCollapsed() {
    const el = _railEl();
    if (!el) return;
    setCollapsed(!el.classList.contains('cr-rail-collapsed'));
  }

  function mount(el) {
    if (!el || el._commentsRailMounted) return;
    el._commentsRailMounted = true;
    setCollapsed(!isOpen(), { persist: false });
    const handle = document.getElementById('cr-comments-resize-handle');
    if (!handle) return;
    let startX, startW;
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      startX = e.clientX;
      startW = el.offsetWidth;
      handle.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      function onMove(ev) {
        const w = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startW - (ev.clientX - startX)));
        el.style.width = w + 'px';
      }
      function onUp() {
        handle.classList.remove('dragging');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (typeof window.savePref === 'function') window.savePref('cr_comments_width', el.offsetWidth);
      }
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  return { mount, render, isOpen, setCollapsed, toggleCollapsed, toggleButtonHtml, orderComments };
});

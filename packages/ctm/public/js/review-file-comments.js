'use strict';

/*
 * review-file-comments.js — line comments on the read-only File pane,
 * anchored to the file's git blob SHA (not its line number alone) so an edit on disk marks
 * the comment stale instead of silently re-anchoring or hiding it.
 *
 * Same dependency-injection shape as review-pane.js: reviews.js's renderSourceView/renderFooter,
 * `api()`, `crState`, and small helpers are private closures, threaded through as `ctx`
 * (public/js/reviews.js's `_panelCtx()`). This module owns the File pane's gutter click/drag,
 * the inline comment form, and rendering existing comments (with the stale badge) — it never
 * touches the diff-pane comment UI (showCommentForm/saveComment in reviews.js), which is
 * untouched by this task.
 */
(function initReviewFileComments(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReviewFileComments = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildReviewFileComments() {
  const BLOB_PREFIX = 'blob:';

  // --- pure core (node-unit-testable) -----------------------------------------------------

  // A File-pane comment is one anchored to a blob (`block_id` starts with 'blob:'). It is
  // stale when the file's CURRENT blob no longer matches the blob it was anchored to — never
  // hidden or re-anchored, just labeled.
  function isFileComment(comment) {
    return !!comment && comment.anchor_kind === 'line' && typeof comment.block_id === 'string' && comment.block_id.startsWith(BLOB_PREFIX);
  }
  function isStale(comment, currentBlob) {
    if (!isFileComment(comment)) return false;
    return comment.block_id !== BLOB_PREFIX + (currentBlob || '');
  }
  // Comments for `filePath`, sorted by line — the shape both the gutter overlay and the
  // comments rail need (rail re-derives its own order across files on top of this).
  function fileComments(comments, filePath) {
    return (comments || [])
      .filter((c) => isFileComment(c) && c.file_path === filePath)
      .sort((a, b) => (a.line_start || 0) - (b.line_start || 0));
  }

  // --- geometry (mirrors reviews.js's private _sourceGeometry — duplicated, not exported) --
  function _geometry(area) {
    const view = area.querySelector('.cr-src-view');
    const pre = area.querySelector('.cr-src-pre');
    if (!view || !pre) return null;
    const lineHeight = parseFloat(window.getComputedStyle(pre).lineHeight);
    const topPad = parseFloat(window.getComputedStyle(view).paddingTop);
    return {
      view,
      lineHeight: Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 18,
      topPad: Number.isFinite(topPad) ? topPad : 0,
    };
  }
  function _lineFromOffsetY(geo, offsetY) {
    return Math.max(1, Math.floor((offsetY - geo.topPad) / geo.lineHeight) + 1);
  }
  function _topForLine(geo, line) {
    return geo.topPad + Math.max(0, line - 1) * geo.lineHeight;
  }

  async function _ensureReview(ctx) {
    const { crState, api } = ctx;
    if (crState.reviewId) return crState.reviewId;
    const project = crState._sourceCwd || (crState.sourceView && crState.sourceView.requestProject) || crState.projectPath;
    const { id } = await api('/reviews', 'POST', {
      session_id: crState.sessionId, project_path: project, base_ref: crState.baseRef || '',
    });
    crState.reviewId = id;
    return id;
  }

  function _closeForm(area) {
    const existing = area.querySelector('.cr-src-comment-form');
    if (existing) existing.remove();
  }

  function _openForm(ctx, area, lineStart, lineEnd) {
    const geo = _geometry(area);
    if (!geo) return;
    _closeForm(area);
    ctx.crState.focusedLine = lineStart;
    const form = document.createElement('div');
    form.className = 'cr-src-comment-form';
    form.style.top = `${_topForLine(geo, lineEnd || lineStart) + geo.lineHeight}px`;
    const label = lineEnd && lineEnd !== lineStart ? `Lines ${lineStart}-${lineEnd}` : `Line ${lineStart}`;
    form.innerHTML = `<div class="cr-src-comment-form-label">${ctx.escHtml(label)}</div>
      <textarea class="cr-src-comment-input" placeholder="Write a review comment..." autofocus></textarea>
      <div class="cr-new-comment-bar">
        <select class="cr-severity-select cr-src-severity-select">
          <option value="comment">Comment</option>
          <option value="suggestion">Suggestion</option>
          <option value="issue">Issue</option>
          <option value="nit">Nit</option>
          <option value="question">Question</option>
        </select>
        <button class="cr-btn primary cr-src-comment-save">Add Comment</button>
        <button class="cr-btn cr-src-comment-cancel">Cancel</button>
      </div>`;
    geo.view.appendChild(form);
    const textarea = form.querySelector('.cr-src-comment-input');
    textarea.focus();
    const save = () => _saveComment(ctx, area, lineStart, lineEnd, textarea.value, form.querySelector('.cr-src-severity-select').value);
    form.querySelector('.cr-src-comment-save').addEventListener('click', save);
    form.querySelector('.cr-src-comment-cancel').addEventListener('click', () => _closeForm(area));
    textarea.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') save();
      if (e.key === 'Escape') _closeForm(area);
    });
  }

  async function _saveComment(ctx, area, lineStart, lineEnd, body, severity) {
    const text = String(body || '').trim();
    if (!text) return;
    const { crState, api } = ctx;
    try {
      await _ensureReview(ctx);
      const blockId = BLOB_PREFIX + (crState.fileBlob || '');
      const { id } = await api(`/reviews/${crState.reviewId}/comments`, 'POST', {
        file_path: crState.activeFile, line_start: lineStart, line_end: lineEnd || lineStart,
        side: 'new', body: text, severity: ctx.normalizeReviewSeverity(severity),
        anchor_kind: 'line', block_id: blockId,
      });
      crState.comments.push({
        id, review_id: crState.reviewId, file_path: crState.activeFile,
        line_start: lineStart, line_end: lineEnd || lineStart, side: 'new',
        body: text, severity: ctx.normalizeReviewSeverity(severity), status: 'open',
        ai_generated: 0, anchor_kind: 'line', block_id: blockId,
      });
    } catch (e) {
      if (typeof window.toast === 'function') window.toast('Failed to save comment: ' + e.message, { type: 'error', key: 'src-comment-save-error' });
      return;
    }
    _closeForm(area);
    ctx.renderSourceView();
    if (window.ReviewCommentsRail) window.ReviewCommentsRail.render(ctx);
  }

  function _renderMarks(ctx, area, geo) {
    const gutter = area.querySelector('.cr-src-gutter');
    if (!gutter) return;
    gutter.querySelectorAll('.cr-src-comment-marks').forEach((n) => n.remove());
    area.querySelectorAll('.cr-src-comment-cards').forEach((n) => n.remove());
    const comments = fileComments(ctx.crState.comments, ctx.crState.activeFile);
    if (!comments.length) return;
    // Appended INSIDE the gutter (not as a `.cr-src-view` flex sibling) so each mark's
    // `top` is relative to the gutter's own top — which already lines up 1:1 with the
    // code's line rows — instead of needing to re-add the view's own padding-top.
    const marksHost = document.createElement('div');
    marksHost.className = 'cr-src-comment-marks';
    for (const c of comments) {
      const mark = document.createElement('div');
      mark.className = 'cr-src-comment-mark' + (isStale(c, ctx.crState.fileBlob) ? ' cr-comment-stale' : '');
      mark.style.top = `${Math.max(0, c.line_start - 1) * geo.lineHeight}px`;
      mark.title = c.body.slice(0, 80);
      marksHost.appendChild(mark);
    }
    gutter.appendChild(marksHost);

    const cardsHost = document.createElement('div');
    cardsHost.className = 'cr-src-comment-cards';
    cardsHost.innerHTML = ctx.renderCommentCards(comments.map((c) => ({
      ...c,
      _stale: isStale(c, ctx.crState.fileBlob),
    })));
    cardsHost.querySelectorAll('.cr-comment-item').forEach((el, i) => {
      if (comments[i] && isStale(comments[i], ctx.crState.fileBlob)) {
        el.classList.add('cr-comment-stale');
        const badge = document.createElement('span');
        badge.className = 'cr-comment-stale-badge';
        badge.textContent = 'stale (file changed)';
        el.querySelector('.cr-comment-header')?.appendChild(badge);
      }
    });
    area.querySelector('.cr-src-view')?.appendChild(cardsHost);
  }

  function _attachGutterEvents(ctx, area) {
    const gutter = area.querySelector('.cr-src-gutter');
    if (!gutter || gutter._fileCommentsWired) return;
    gutter._fileCommentsWired = true;
    gutter.style.cursor = 'pointer';
    let dragStart = null;
    gutter.addEventListener('mousedown', (e) => {
      const geo = _geometry(area);
      if (!geo) return;
      const rect = geo.view.getBoundingClientRect();
      const line = _lineFromOffsetY(geo, e.clientY - rect.top);
      if (e.shiftKey && ctx.crState.selectStart && ctx.crState.selectStart.file === ctx.crState.activeFile) {
        const lo = Math.min(ctx.crState.selectStart.line, line);
        const hi = Math.max(ctx.crState.selectStart.line, line);
        ctx.crState.selectStart = null;
        _openForm(ctx, area, lo, hi);
        return;
      }
      dragStart = line;
      ctx.crState.selectStart = { file: ctx.crState.activeFile, line };
    });
    document.addEventListener('mouseup', (e) => {
      if (dragStart == null) return;
      const geo = _geometry(area);
      dragStart = null;
      if (!geo || !area.isConnected) return;
      const rect = geo.view.getBoundingClientRect();
      const line = _lineFromOffsetY(geo, e.clientY - rect.top);
      const lo = Math.min(ctx.crState.selectStart ? ctx.crState.selectStart.line : line, line);
      const hi = Math.max(ctx.crState.selectStart ? ctx.crState.selectStart.line : line, line);
      _openForm(ctx, area, lo, hi);
    });
  }

  // Called from reviews.js's renderSourceView(), after the ok-kind HTML is in the DOM —
  // renders existing comment marks/cards and wires the gutter for new ones.
  function _isFilePane(ctx) {
    return ctx.crState.reviewType === 'src' || ctx.crState.pane === 'file';
  }

  function render(ctx, area) {
    if (!area || !_isFilePane(ctx)) return;
    const geo = _geometry(area);
    if (!geo) return;
    _closeForm(area);
    _renderMarks(ctx, area, geo);
    _attachGutterEvents(ctx, area);
  }

  // `c` shortcut: open the form at the last-focused/clicked gutter line (or the current
  // sourceLine if nothing was clicked yet).
  function openFormAtFocusedLine(ctx) {
    const area = document.getElementById('cr-diff-area');
    if (!area || !_isFilePane(ctx)) return;
    const line = ctx.crState.focusedLine || ctx.crState.sourceLine || 1;
    _openForm(ctx, area, line, line);
  }

  // `n`/`p` in the File pane: step to the next/prev comment on the active file.
  function stepComment(ctx, dir) {
    const comments = fileComments(ctx.crState.comments, ctx.crState.activeFile);
    if (!comments.length) return;
    const cur = comments.findIndex((c) => c.line_start >= (ctx.crState.sourceLine || 1));
    let idx = dir > 0 ? cur + 1 : cur - 1;
    if (dir > 0 && (cur === -1 || comments[cur].line_start === ctx.crState.sourceLine)) idx = (cur === -1 ? 0 : cur + 1);
    if (idx < 0) idx = comments.length - 1;
    if (idx >= comments.length) idx = 0;
    ctx.crState.sourceLine = comments[idx].line_start;
    ctx.renderSourceView();
  }

  return { render, openFormAtFocusedLine, stepComment, isFileComment, isStale, fileComments };
});

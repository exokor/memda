'use strict';

/*
 * review-edit.js — an explicit Edit mode on the File pane. A monospace
 * <textarea> with the same line-number gutter as the read-only source viewer
 * (public/js/reviews.js's renderSourceOkHtml/.cr-src-gutter), Save through
 * `PUT /api/reviews/file` guarded by an If-Match blob (lib/review-blob.js's blobSha1,
 * mirrored server-side), a 409 Reload/Overwrite flow, and disabled states for a file at a
 * ref, binary, or over 2 MB.
 *
 * reviews.js's render functions/api()/crState are private closures inside
 * `_ctmReviewsMain()` — not on `window` — so, like review-pane.js, this module takes them
 * all as an explicit `ctx` rather than reaching for globals that don't exist. reviews.js
 * only wires `CR.editAction(name)` to call in here with that `ctx`.
 *
 * `canEdit(state, source)` and `saveDecision(status, body)` are pure and node-unit-testable
 * (required by tests-integration/review-file-write.test.js) — they take plain data, not DOM
 * or `ctx`, so a test can require() this file directly the same way
 * tests/review-tree.test.js requires public/js/review-tree.js.
 */

(function initReviewEdit(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReviewEdit = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildReviewEdit() {
  const DISABLED_REASON_TITLES = {
    unsupported: 'Edit is only available for a file opened from the Source view',
    unavailable: 'File is not loaded',
    ref: 'Editing is disabled while viewing a historical revision (not the working tree)',
    binary: 'Editing is disabled for binary files',
    'too-large': 'Editing is disabled for files over 2 MB',
  };
  // The navigation the user was blocked from, deferred until they click
  // Discard on guardNavigation()'s bar (or dropped entirely on Keep editing / another mount).
  let _pendingProceed = null;

  // Pure: does the currently loaded `source` (crState.sourceView shape from
  // CTMSourceViewCore.classifySourceResponse) allow entering Edit mode? Eligible in the
  // standalone Source view (`reviewType === 'src'`) or the File pane of a code review
  // (`pane === 'file'`) — NOT the Diff pane. `state` only needs `.reviewType`/`.pane` —
  // kept separate from `source` so a test can vary either independently.
  function canEdit(state, source) {
    if (!state || !(state.reviewType === 'src' || state.pane === 'file')) return { ok: false, reason: 'unsupported' };
    if (!source || source.kind !== 'ok') {
      const reason = source && (source.kind === 'binary' || source.kind === 'too-large') ? source.kind : 'unavailable';
      return { ok: false, reason };
    }
    if (source.revision && source.revision.kind === 'ref' && source.revision.ref) {
      return { ok: false, reason: 'ref' };
    }
    return { ok: true, reason: '' };
  }

  // Pure: maps a PUT /api/reviews/file response (status + parsed body) to what the UI
  // should do next. Kept separate from the fetch call itself so it's testable without a
  // server.
  function saveDecision(status, body) {
    body = body || {};
    if (status === 200) return { action: 'saved', blob: body.blob || '' };
    if (status === 409) return { action: 'conflict', blob: body.blob || '' };
    if (status === 413) return { action: 'error', message: 'File is too large to save (over 2 MB).' };
    if (status === 415) return { action: 'error', message: 'File looks binary and cannot be edited.' };
    if (status === 403) return { action: 'error', message: 'Not authorized to write this file.' };
    return { action: 'error', message: body.error || ('Save failed (HTTP ' + status + ')') };
  }

  // Header control(s) for the source header (public/js/reviews.js's renderSourceHeader):
  // an "Edit" button (disabled with a title when canEdit() says no), swapped for
  // Save/Cancel + a dirty flag once `crState.pane === 'edit'`.
  function headerButtonHtml(crState) {
    if (crState.pane === 'edit') {
      const dirty = !!crState._editDirty;
      return '<div class="cr-edit-actions">'
        + '<span class="cr-edit-dirty-flag">' + (dirty ? '● Unsaved' : 'Saved') + '</span>'
        + '<button class="cr-btn" type="button" onclick="CR.editAction(\'cancel\')">Cancel</button>'
        + '<button class="cr-btn primary" type="button" onclick="CR.editAction(\'save\')" title="Save (Cmd/Ctrl+S)">Save</button>'
        + '</div>';
    }
    const decision = canEdit(crState, crState.sourceView);
    const title = decision.ok ? 'Edit file (e)' : (DISABLED_REASON_TITLES[decision.reason] || 'Editing unavailable');
    return '<button class="cr-btn" type="button" ' + (decision.ok ? '' : 'disabled ') + 'title="' + title.replace(/"/g, '&quot;') + '" onclick="CR.editAction(\'mount\')">&#x270E; Edit</button>';
  }

  // The Source view (renderSourceHeader, Code|Source tabs) and the File pane of a code
  // review (renderHeader, Code|Docs tabs) each own the header while editing — route to
  // whichever one owns the current crState.reviewType instead of hard-coding the Source one.
  function _header(ctx) {
    return (ctx.crState.reviewType === 'src' ? ctx.renderSourceHeader : ctx.renderHeader)();
  }

  function _lineNumbers(text) {
    const count = Math.max(1, text.length ? text.split('\n').length : 1);
    let out = '';
    for (let i = 1; i <= count; i++) out += (i > 1 ? '\n' : '') + i;
    return out;
  }

  function _bar(html) {
    if (typeof document === 'undefined') return; // node test environment: no DOM to update
    const el = document.getElementById('cr-edit-bar');
    if (el) el.innerHTML = html || '';
  }

  function _renderEditor(ctx, text) {
    const area = document.getElementById('cr-diff-area');
    if (!area) return;
    area.innerHTML = '<div class="cr-src-view cr-edit-view">'
      + '<div class="cr-src-gutter cr-edit-gutter" aria-hidden="true">' + ctx.escHtml(_lineNumbers(text)) + '</div>'
      + '<div class="cr-src-code-wrap cr-edit-code-wrap">'
      + '<textarea class="cr-edit-textarea" spellcheck="false" wrap="off">' + ctx.escHtml(text) + '</textarea>'
      + '</div></div>'
      + '<div class="cr-edit-bar" id="cr-edit-bar"></div>';
    const textarea = area.querySelector('.cr-edit-textarea');
    const gutter = area.querySelector('.cr-edit-gutter');
    if (!textarea || !gutter) return;
    textarea.addEventListener('scroll', () => { gutter.scrollTop = textarea.scrollTop; });
    textarea.addEventListener('input', () => {
      ctx.crState._editDirty = textarea.value !== ctx.crState._editOriginal;
      gutter.textContent = _lineNumbers(textarea.value);
      _header(ctx);
    });
    textarea.addEventListener('keydown', (e) => _onKeydown(ctx, e));
    textarea.focus();
  }

  function _onKeydown(ctx, e) {
    if (e.key === 'Tab') {
      e.preventDefault();
      const ta = e.target;
      const start = ta.selectionStart, end = ta.selectionEnd;
      ta.value = ta.value.slice(0, start) + '  ' + ta.value.slice(end);
      ta.selectionStart = ta.selectionEnd = start + 2;
      ta.dispatchEvent(new Event('input'));
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault();
      save(ctx);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel(ctx);
    }
  }

  function mount(ctx) {
    const { crState } = ctx;
    const decision = canEdit(crState, crState.sourceView);
    if (!decision.ok) return;
    const view = crState.sourceView;
    const text = (view.lines || []).map((l) => l.text).join('\n');
    crState.pane = 'edit';
    crState._editOriginal = text;
    crState._editDirty = false;
    crState._editConflict = null;
    _header(ctx);
    _renderEditor(ctx, text);
  }

  function _exitEdit(ctx) {
    const { crState } = ctx;
    crState.pane = crState.reviewType === 'src' ? 'diff' : 'file';
    crState._editDirty = false;
    crState._editConflict = null;
    _header(ctx);
    ctx.renderSourceView();
  }

  function _isDirty(ctx) {
    const { crState } = ctx;
    const area = (typeof document !== 'undefined') ? document.getElementById('cr-diff-area') : null;
    const textarea = area && area.querySelector('.cr-edit-textarea');
    return textarea ? textarea.value !== crState._editOriginal : !!crState._editDirty;
  }

  function cancel(ctx) {
    if (!_isDirty(ctx)) { _exitEdit(ctx); return; }
    _bar('<div class="cr-edit-conflict-bar">'
      + '<span>Discard changes?</span>'
      + '<button class="cr-btn" type="button" onclick="CR.editAction(\'discardKeep\')">Keep editing</button>'
      + '<button class="cr-btn primary" type="button" onclick="CR.editAction(\'discardConfirm\')">Discard</button>'
      + '</div>');
  }

  // The single navigation choke point. Every place that would replace
  // #cr-diff-area or leave the current file (tree row click, Diff|File toggle, Code|Docs,
  // back-to-hub) must route its actual work through `proceed` here instead of calling it
  // directly, so a dirty edit is never silently discarded. Not in edit mode, or not dirty:
  // `proceed()` fires synchronously (same behavior as before this existed). Dirty: shows the
  // SAME in-page discard bar `cancel()` uses; "Discard" exits edit mode and then runs the
  // deferred `proceed`; "Keep editing" drops the pending navigation entirely.
  function guardNavigation(ctx, proceed) {
    if (ctx.crState.pane !== 'edit') { proceed(); return; }
    if (!_isDirty(ctx)) { _exitEdit(ctx); proceed(); return; }
    _pendingProceed = proceed;
    _bar('<div class="cr-edit-conflict-bar">'
      + '<span>Discard changes?</span>'
      + '<button class="cr-btn" type="button" onclick="CR.editAction(\'discardKeep\')">Keep editing</button>'
      + '<button class="cr-btn primary" type="button" onclick="CR.editAction(\'guardDiscard\')">Discard</button>'
      + '</div>');
  }

  async function _reload(ctx) {
    const { crState } = ctx;
    crState.pane = crState.reviewType === 'src' ? 'diff' : 'file';
    crState._editDirty = false;
    crState._editConflict = null;
    crState._editOriginal = null;
    try {
      const project = crState._sourceCwd || crState.projectPath || '';
      const data = await ctx.api(ctx.CTMSourceViewCore.buildSourceRequestPath({ cwd: project, path: crState.activeFile || '', sessionId: crState.sessionId || '' }));
      crState.sourceView = ctx.CTMSourceViewCore.classifySourceResponse(200, data);
      if (crState.sourceView.kind === 'ok') {
        crState.source = crState.sourceView;
        crState.fileBlob = data.blob || crState.fileBlob;
      }
    } catch (e) {
      crState.sourceView = { kind: 'error', message: (e && e.message) || 'Failed to reload file' };
    }
    _header(ctx);
    ctx.renderSourceView();
  }

  async function save(ctx, overwriteBlob) {
    const { crState } = ctx;
    const area = document.getElementById('cr-diff-area');
    const textarea = area && area.querySelector('.cr-edit-textarea');
    if (!textarea) return;
    const content = textarea.value;
    const ifMatchBlob = overwriteBlob || crState.fileBlob || '';
    const project = crState._sourceCwd || crState.projectPath || '';
    const path = (crState.source && (crState.source.requestPath || crState.source.path)) || crState.activeFile || '';
    _bar('');
    try {
      const data = await ctx.api('/reviews/file', 'PUT', { project, path, content, ifMatchBlob, sessionId: crState.sessionId || '' });
      const decision = saveDecision(200, data);
      crState.fileBlob = decision.blob;
      crState._editConflict = null;
      void ctx.api('/reviews/refresh', 'POST', { project }).catch(() => { /* expected: refresh is fire-and-forget; the write itself already succeeded */ });
      await _reload(ctx);
    } catch (e) {
      const status = Number(e && e.status) || 0;
      const decision = saveDecision(status, e && e.data);
      if (decision.action === 'conflict') {
        crState._editConflict = { blob: decision.blob };
        _bar('<div class="cr-edit-conflict-bar">'
          + '<span>File changed on disk</span>'
          + '<button class="cr-btn" type="button" onclick="CR.editAction(\'reload\')">Reload</button>'
          + '<button class="cr-btn primary" type="button" onclick="CR.editAction(\'overwrite\')">Overwrite</button>'
          + '</div>');
        return;
      }
      _bar('<div class="cr-edit-conflict-bar cr-edit-error-bar">'
        + '<span>' + ctx.escHtml(decision.message) + '</span>'
        + '<button class="cr-btn" type="button" onclick="CR.editAction(\'dismissError\')">Dismiss</button>'
        + '</div>');
    }
  }

  // Single dispatch entry point — reviews.js's onclick handlers and the `e`/Cmd+S/Esc
  // shortcuts all call `CR.editAction(name)`, which forwards here with the panel ctx.
  async function perform(ctx, action) {
    if (action === 'mount') return mount(ctx);
    if (action === 'save') return save(ctx);
    if (action === 'cancel') return cancel(ctx);
    if (action === 'discardKeep') { _pendingProceed = null; return _bar(''); }
    if (action === 'discardConfirm') return _exitEdit(ctx);
    if (action === 'dismissError') return _bar('');
    if (action === 'reload') return _reload(ctx);
    if (action === 'guardDiscard') {
      const proceed = _pendingProceed;
      _pendingProceed = null;
      _exitEdit(ctx);
      _bar('');
      if (proceed) proceed();
      return undefined;
    }
    if (action === 'overwrite') {
      const conflict = ctx.crState._editConflict;
      if (!conflict) return undefined;
      ctx.crState._editConflict = null;
      return save(ctx, conflict.blob);
    }
    return undefined;
  }

  return { mount, save, cancel, perform, canEdit, saveDecision, headerButtonHtml, guardNavigation };
});

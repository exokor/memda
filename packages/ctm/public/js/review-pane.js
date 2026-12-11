'use strict';

/*
 * review-pane.js — routes a tree row click (or the Diff|File toggle) to
 * either the diff or the read-only source viewer, in the same center pane.
 *
 * reviews.js's own render functions (renderHeader/renderTreePane/renderDiff/renderSourceView),
 * `api()`, and `crState` are private closures inside `_ctmReviewsMain()` — not on `window` —
 * so this module takes them all as an explicit `ctx` (same dependency-injection shape as
 * review-tree.js's `mount(el, opts)`), rather than reaching for globals that don't exist.
 * reviews.js only wires `CR.openTreeFile`/`CR.setPane` to call in here with that `ctx`.
 */

(function initReviewPane(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReviewPane = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildReviewPane() {
  // Reuses the read-only source viewer (ctx.renderSourceView, unchanged) at the working
  // tree; never resets crState.files/projectPath, so the diff this pane was opened from can
  // still be toggled back to.
  async function _openFilePane(ctx, path) {
    const { crState } = ctx;
    crState.pane = 'file';
    crState.activeFile = path;
    ctx.renderHeader();
    ctx.renderTreePane();
    try {
      const data = await ctx.api(ctx.CTMSourceViewCore.buildSourceRequestPath({ cwd: crState.projectPath, path, sessionId: crState.sessionId || '' }));
      crState.sourceView = ctx.CTMSourceViewCore.classifySourceResponse(200, data);
      if (crState.sourceView.kind === 'ok') { crState.source = crState.sourceView; crState.sourceLine = 1; crState.fileBlob = data.blob || null; }
    } catch (e) {
      const status = Number(e && e.status) || 0;
      crState.sourceView = (status === 403 || status === 413)
        ? ctx.CTMSourceViewCore.classifySourceResponse(status, e.data || {})
        : { kind: 'error', message: (e && e.message) || 'Failed to load file' };
    }
    // The user may have navigated away (Docs/Source, another file) while the fetch above
    // was in flight — don't stomp whatever header/pane they're looking at now.
    if (crState.pane !== 'file' || crState.activeFile !== path) return;
    // The Edit button's canEdit() decision depends on crState.sourceView.kind, which
    // only settles once the fetch above resolves — re-render the header (same as
    // CR.openSourceView does for the Source view) so a loaded file's Edit button actually
    // enables instead of staying stuck on its pre-fetch "File is not loaded" disabled state.
    ctx.renderHeader();
    ctx.renderSourceView();
  }

  // a file IN the current diff (unless the explicit File-side toggle forced it)
  // shows its diff; anything else opens the File pane. Updates `&file=` either way.
  function openTreeFile(ctx, path, forcePane) {
    // A tree row click / Diff|File toggle is a navigation choke point — route
    // the actual work through guardNavigation() so a dirty Edit-mode textarea shows the
    // discard-confirm bar instead of silently losing the user's edits. Not in edit mode, or
    // not dirty: `proceed` runs synchronously, same as before this guard existed.
    const proceed = () => {
      const params = ctx.paramsFromHash(location.hash);
      params.set('file', path);
      ctx.replaceHash('#review&' + params.toString());
      const inDiff = ctx.crState.files.some((f) => f.path === path);
      if (inDiff && forcePane !== 'file') {
        if (!document.querySelector('#cr-diff-area .cr-diff-file-section')) ctx.renderDiff();
        ctx.selectFile(path);
        return;
      }
      _openFilePane(ctx, path);
    };
    if (window.ReviewEdit) window.ReviewEdit.guardNavigation(ctx, proceed);
    else proceed();
  }

  // setPane (the Diff|File toggle) delegates to openTreeFile above, so it is covered by the
  // same guardNavigation() choke point transitively — no separate guard needed here.
  function setPane(ctx, pane) {
    if (!ctx.crState.activeFile) return;
    openTreeFile(ctx, ctx.crState.activeFile, pane);
  }

  // `n`/`p` in the diff pane step to the next/prev hunk header of the
  // active file, scrolling #cr-diff-area to it. No-op outside the diff pane / with no hunks.
  function stepHunk(ctx, dir) {
    const section = document.querySelector(`.cr-diff-file-section[data-file-path="${CSS.escape(ctx.crState.activeFile || '')}"]`);
    if (!section) return;
    const headers = Array.from(section.querySelectorAll('.cr-diff-hunk-header'));
    if (!headers.length) return;
    const areaTop = (document.getElementById('cr-diff-area') || {}).getBoundingClientRect?.().top || 0;
    let idx = headers.findIndex((h) => h.getBoundingClientRect().top - areaTop > 4);
    if (idx === -1) idx = dir > 0 ? 0 : headers.length - 1;
    else idx = Math.max(0, Math.min(headers.length - 1, idx + (dir > 0 ? 0 : -1)));
    headers[idx].scrollIntoView({ block: 'center' });
  }

  // The common crState reset shared by CR.openReview
  // ('code'), CR.openDocumentReview ('doc'), and CR.openSourceView ('src') in reviews.js,
  // extracted here (no file-size ceiling) instead of compressed onto a handful of
  // multi-statement lines to hold reviews.js's ceiling — that compression defeated the
  // point of the ceiling by trading line COUNT for line READABILITY. One statement per
  // line; mutates `crState` in place and returns nothing, same contract as reviews.js's
  // own reset blocks it replaces.
  function resetState(crState, kind, opts) {
    opts = opts || {};
    crState._view = 'review';
    crState.files = [];
    crState.comments = [];
    crState.activeFile = opts.filePath || null;
    crState.reviewId = null;
    crState.document = null;
    crState.documentCandidates = null;
    crState.activeBlock = null;
    crState.tree = null;
    crState.pane = 'diff';
    crState.fileBlob = null;
    // Edit-mode scratch state, so a fresh CR.openReview/openDocumentReview/
    // openSourceView never inherits a stale dirty flag or pending 409 conflict from a
    // previously open file's edit session.
    crState._editDirty = false;
    crState._editOriginal = null;
    crState._editConflict = null;
    crState.focusedLine = null;
    crState.baseRef = '';
    crState.branch = '';
    crState.reviewType = kind;
    crState.projectPath = opts.projectPath || null;
    crState.sessionId = opts.sessionId || null;
    // one machine per open review, set BEFORE the first request. An explicit opts.machine
    // wins (it may legitimately be '' for a hub-local target); otherwise derive it from the
    // session — a mirror session routes its review to its box.
    crState.machine = opts.machine !== undefined ? String(opts.machine || '')
      : (globalThis.ReviewTarget ? globalThis.ReviewTarget.forSession(opts.sessionId) : '');
    // A File-pane save (crState.pane === 'file') reads this cwd too — always set it
    // here, for every kind, so a stale cwd from an earlier Source view can never leak into
    // a later code review's File-pane save.
    crState._sourceCwd = opts.cwd || '';
    if (kind === 'doc') {
      crState.docLine = opts.targetLine;
    }
    if (kind === 'src') {
      crState.source = null;
      crState.sourceView = { kind: 'loading' };
      crState.sourceLine = opts.targetLine;
      // A same-file/-project reopen must keep its already-created
      // review + comments — opts.keepReview is `{ id, comments } | null`, computed by the
      // caller BEFORE this reset (it needs the pre-reset crState to decide).
      if (opts.keepReview) {
        crState.reviewId = opts.keepReview.id;
        crState.comments = opts.keepReview.comments;
      }
    }
  }

  // reviews.js's CR.refreshDocument used to fall through to
  // CR.refreshDiff() whenever `crState.document` was missing — which is ALWAYS true the
  // moment the Docs tab opens with nothing selected yet, so hitting Refresh there quietly
  // rendered a code diff underneath the Docs chrome. The only time refreshing should touch
  // the diff at all is when the user isn't in doc mode in the first place; with no document
  // loaded in doc mode, refresh reloads the doc list (ctx.reloadDocumentList) and does
  // nothing else — never `loadDiff`/`refreshDiff`. Extracted here (not reviews.js, which is
  // at its file-size-lint ceiling) so a node test can drive it with a fake `ctx` and assert
  // `loadDiff` is never called.
  async function refreshDocumentPane(ctx) {
    if (ctx.crState.reviewType !== 'doc') {
      await ctx.loadDiff();
      return;
    }
    if (!ctx.crState.document || !ctx.crState.document.path) {
      if (typeof ctx.reloadDocumentList === 'function') await ctx.reloadDocumentList();
      return;
    }
    await ctx.openDocumentReview(ctx.crState.document.path, ctx.crState.docLine || ctx.crState.document.line || 1, { sessionId: ctx.crState.sessionId });
  }

  return { openTreeFile, setPane, stepHunk, resetState, refreshDocumentPane };
});

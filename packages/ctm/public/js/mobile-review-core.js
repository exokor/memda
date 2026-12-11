'use strict';
/*
 * mobile-review-core.js — pure, node-testable logic for the phone review screen.
 * Shapes an API diff into mobile rows, summarizes files, and builds comment/verdict
 * payloads. No window/document at load (mirrors file-context-menu.js).
 */
(function initMobileReviewCore(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MobileReviewCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function build() {
  function diffFileToRows(file) {
    if (!file || !Array.isArray(file.hunks)) return [];
    const rows = [];
    for (const hunk of file.hunks) {
      rows.push({
        kind: 'hunk', oldNum: null, newNum: null,
        text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.header || ''}`.trimEnd(),
      });
      for (const line of (hunk.lines || [])) {
        const kind = line.type === 'add' ? 'add' : line.type === 'del' ? 'del' : 'ctx';
        rows.push({ kind, oldNum: line.oldNum ?? null, newNum: line.newNum ?? null, text: String(line.content ?? '') });
      }
    }
    return rows;
  }

  function fileSwitcherItems(files, comments) {
    const open = Array.isArray(comments) ? comments : [];
    const countFor = (p) => open.filter(c => c.file_path === p && (c.status || 'open') === 'open').length;
    return (files || []).map(f => ({
      path: f.path,
      additions: Number(f.additions || 0),
      deletions: Number(f.deletions || 0),
      comments: countFor(f.path),
      binary: !!f.isBinary,
      untracked: !!f.untracked,
      tooLarge: !!f.tooLarge,
    }));
  }

  function commentAnchor({ file, line, side } = {}) {
    const n = Math.max(1, Number(line) || 1);
    return { file_path: String(file || ''), line_start: n, line_end: n, side: side === 'old' ? 'old' : 'new', anchor_kind: 'line' };
  }

  function verdictPrompt({ verdict, overall, commentCount } = {}) {
    const n = Number(commentCount || 0);
    const head = verdict === 'approve'
      ? 'I approve these changes.'
      : `I've requested changes (${n} comment${n === 1 ? '' : 's'}).`;
    const note = String(overall || '').trim();
    return note ? `${head}\n\nOverall: ${note}` : head;
  }

  // The phone review's error copy (moved out of public/m/app.js, which is at its line freeze).
  function reviewErrorCode(err) {
    return String((err && (err.code || err.message)) || '');
  }

  // A 503 machine_unreachable names the box. The viewer, the review page and
  // the phone's toast all show this ONE string; '' for every other error.
  function machineRefusalText(err) {
    const body = (err && err.body) || {};
    if ((err && err.code) !== 'machine_unreachable' && body.code !== 'machine_unreachable') return '';
    return `${body.machineName || (err && err.machineName) || 'The machine that owns this session'} is unreachable. Retry when ready.`;
  }

  function reviewErrorMessage(err) {
    const refusal = machineRefusalText(err);
    if (refusal) return refusal;
    const code = reviewErrorCode(err);
    if (code === 'loopback_only') return 'This review action is only available on the computer running CTM.';
    if (code === 'insufficient_scope' || (err && err.status) === 401) return 'Sign in again to review.';
    return (err && err.message) || 'Failed to load review';
  }

  return { diffFileToRows, fileSwitcherItems, commentAnchor, verdictPrompt, reviewErrorCode, machineRefusalText, reviewErrorMessage };
});

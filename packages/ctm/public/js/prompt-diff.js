'use strict';

// ============================================================
// Prompt version diff — pure LCS line diff for the side-by-side
// version comparison. Unit-tested (tests/prompt-diff.test.js);
// also loaded in the browser as window.PromptDiff.
// ============================================================
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PromptDiff = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Longest-common-subsequence line diff. Returns ordered ops:
  // {type:'eq'|'del'|'add', text}. Deletions precede additions in a change.
  function diffLines(oldText, newText) {
    const a = oldText ? String(oldText).split('\n') : [];
    const b = newText ? String(newText).split('\n') : [];
    const n = a.length, m = b.length;
    // DP table of LCS lengths
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const ops = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { ops.push({ type: 'eq', text: a[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: 'del', text: a[i] }); i++; }
      else { ops.push({ type: 'add', text: b[j] }); j++; }
    }
    while (i < n) { ops.push({ type: 'del', text: a[i] }); i++; }
    while (j < m) { ops.push({ type: 'add', text: b[j] }); j++; }
    return ops;
  }

  function diffStats(ops) {
    let added = 0, removed = 0;
    for (const op of (ops || [])) {
      if (op.type === 'add') added++;
      else if (op.type === 'del') removed++;
    }
    return { added, removed };
  }

  return { diffLines, diffStats, escapeHtml };
});

'use strict';

// Bind a session to the git worktree it is ACTUALLY working in, using the only
// reliable in-memory signal available for a session that never chdir'd: its own
// rendered output.
//
// WHY THIS EXISTS
// CTM resolves a session's branch chip by running git in the session's runtime
// cwd, which only advances from provider hooks / the UI. A coding agent that
// creates a worktree and drives it via `git -C <worktree> …` (Codex does this —
// it never `cd`s) leaves the process cwd at the launch dir (usually main), so the
// chip stays empty. The worktree path only ever surfaces in the terminal output.
//
// THE CHEAP, SAFE FORMULATION
// We do NOT extract arbitrary paths from output (fragile, false-positive prone).
// The caller already holds the authoritative, off-thread-cached list of the
// repo's worktrees. So the question reduces to a substring search: of those
// KNOWN worktree paths, which one does the visible output most-recently mention?
// Only a real registered worktree can match, so a false positive is impossible.
//
// Pure + deterministic (no clock, no DOM, no I/O). The caller decides when to run
// it (only for chip-less sessions with fresh output) and what to do with the hit.

function stripAnsi(text) {
  return String(text == null ? '' : text)
    // CSI (incl. Codex's cursor-forward \x1b[1C used for spaces), then OSC.
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

// Normalize the output source to a single searchable string. Accepts a raw
// string, an array of scrollback rows, or a {data, scrollbackRows} pair.
function toSearchText(text) {
  if (text == null) return '';
  if (Array.isArray(text)) return text.map((r) => String(r == null ? '' : r)).join('\n');
  if (typeof text === 'object') {
    const data = text.data == null ? '' : String(text.data);
    const rows = Array.isArray(text.scrollbackRows)
      ? text.scrollbackRows.map((r) => String(r == null ? '' : r)).join('\n')
      : '';
    // Scrollback is older (above), the viewport data is newer (below); order so a
    // "last mention" in the live viewport correctly outranks one in scrollback.
    return rows + '\n' + data;
  }
  return String(text);
}

// A worktree path is an ANCESTOR mention (not a real cwd) when the very next char
// is '/', i.e. the output actually names a DEEPER path. Reject those so the parent
// dir never wins over the specific worktree the session is in.
function isAncestorMention(haystack, idx, pathLen) {
  return haystack[idx + pathLen] === '/';
}

// findWorktreeMentionInOutput({ text, worktreePaths }) -> string | null
//   text         : string | string[] | { data, scrollbackRows }
//   worktreePaths: known worktree paths to look for (from `git worktree list`)
// Returns the known worktree path whose LAST standalone occurrence is latest in
// the output, or null when none is mentioned. Ties (prefix-sibling worktrees that
// start at the same index, e.g. ".../feat" vs ".../feature-x") resolve to the
// LONGER path — the more specific worktree the output actually names.
function findWorktreeMentionInOutput(input) {
  if (!input || typeof input !== 'object') return null;
  const paths = Array.isArray(input.worktreePaths) ? input.worktreePaths : [];
  if (!paths.length) return null;
  const haystack = stripAnsi(toSearchText(input.text));
  if (!haystack) return null;

  let best = null;
  let bestPos = -1;
  for (const raw of paths) {
    const p = String(raw == null ? '' : raw);
    if (!p) continue;
    // Most-recent mention of THIS path; skip back past ancestor-only mentions
    // (path followed by '/', i.e. a deeper path is what's really named).
    let pos = haystack.lastIndexOf(p);
    while (pos >= 0 && isAncestorMention(haystack, pos, p.length)) {
      pos = haystack.lastIndexOf(p, pos - 1);
    }
    if (pos < 0) continue;
    if (pos > bestPos || (pos === bestPos && best && p.length > best.length)) {
      bestPos = pos;
      best = p;
    }
  }
  return best;
}

module.exports = {
  findWorktreeMentionInOutput,
  // exported for tests / reuse
  _internal: { stripAnsi, toSearchText, isAncestorMention },
};

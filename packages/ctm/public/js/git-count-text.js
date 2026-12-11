// public/js/git-count-text.js
//
// ONE source for a git count chip's TEXT, shared by the desktop dashboard (public/index.html) and
// the phone (public/m/app.js).
// A `<script>` like public/js/landing-chip-text.js, so the "phone parity" rule is true by
// construction instead of by review.
//
// Every count chip names its operands — "<N> commit(s) on <head> not on <base> in <repo>".
// When the observed repo is not the session's own, the first line is "Last worked in <path>".
// An unknown (null/absent/negative/non-integer) count renders NOTHING — `count()` returns null
//      and `title()` returns ''. It never coerces to 0 and never falls through to another field.
//
// Nothing here is HTML: the callers escape. The parts carry only numbers, closed-set state words and
// strings the caller already holds.
//
//   count(n) — a non-negative integer, or null. `undefined`, `null`, `''`, NaN, Infinity, a
// negative, a non-integer and any non-number all read null. A genuine 0 reads 0 (a known 0
//     still renders no arrow chip at the call site, but it is a known fact, not an unknown one).
//   title({ n, head, base, repoRoot, foreignOf, patchEquivalence, home }) — the tooltip/aria text,
//     exactly '' when count(n) === null. `head` is `{ branch, oid }` (branch wins; else
//     "detached HEAD <oid7>") or a non-empty branch-name string. `repo` is the basename of
//     `repoRoot`; " in <repo>" is omitted when repoRoot is null/empty. `home`, when the caller
//     passes it, is replaced by "~" at the front of a path — so `~/projects/x` reads as a person writes it.
//     `patchEquivalence === false` appends " (patch-equivalent commits not deduplicated)".
//   firstKnownCount(...values) — the first value `count()` accepts (a KNOWN 0 wins), else null.
//   diffCountTitle(diff) — `title()` for a phone `sessionWorktreeDiff()` shape.
'use strict';

(function () {
  // Never coerce. Only a real, finite, non-negative integer is a count.
  function count(n) {
    return Number.isInteger(n) && n >= 0 ? n : null;
  }

  // The last path segment, for a POSIX path. Trailing slashes are ignored; '' for a non-string.
  function basename(p) {
    if (typeof p !== 'string') return '';
    const trimmed = p.replace(/\/+$/, '');
    if (!trimmed) return p.startsWith('/') ? '/' : '';
    const slash = trimmed.lastIndexOf('/');
    return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  }

  // Show $HOME as "~" when the caller knows it. A path outside home is returned unchanged.
  function tildePath(p, home) {
    if (typeof p !== 'string' || !p) return '';
    if (typeof home !== 'string' || !home) return p;
    const prefix = home.replace(/\/+$/, '');
    if (!prefix) return p;
    if (p === prefix) return '~';
    return p.startsWith(`${prefix}/`) ? `~${p.slice(prefix.length)}` : p;
  }

  // The head is a branch name, or "detached HEAD <oid7>" when the caller has only an oid.
  function headText(head) {
    if (typeof head === 'string' && head.trim()) return head.trim();
    if (head && typeof head === 'object') {
      const branch = typeof head.branch === 'string' ? head.branch.trim() : '';
      if (branch) return branch;
      const oid = typeof head.oid === 'string' ? head.oid.trim() : '';
      if (oid) return `detached HEAD ${oid.slice(0, 7)}`;
    }
    return 'unknown';
  }

  function title({ n, head, base, repoRoot, foreignOf, patchEquivalence, home } = {}) {
    const c = count(n);
    if (c === null) return '';
    const baseText = typeof base === 'string' && base.trim() ? base.trim() : 'configured base';
    const repo = basename(repoRoot);
    let line = `${c} commit${c === 1 ? '' : 's'} on ${headText(head)} not on ${baseText}${repo ? ` in ${repo}` : ''}`;
    if (patchEquivalence === false) line += ' (patch-equivalent commits not deduplicated)';
    // The observed checkout differs from the session's own — say where it last worked, then the
    // true count. The chip itself stays.
    if (typeof foreignOf === 'string' && foreignOf.trim()) {
      return `Last worked in ${tildePath(repoRoot, home)}\n${line}`;
    }
    return line;
  }

  // A count is a count only when the field is a real non-negative integer. Walk the fallback
  // field names for OLDER payloads — a KNOWN 0 is a value and never falls through to the next name,
  // and an absent field stays null (no `||` chain, which read a known 0 as "try the next field").
  // The phone's `sessionWorktreeDiff` uses this to pick the commit count for a card.
  function firstKnownCount(...values) {
    for (const value of values) {
      const c = count(value);
      if (c !== null) return c;
    }
    return null;
  }

  // The ONE title for a worktree diff's commit count, shared by the phone's home row mark
  // and its worktree-sheet chips — so the phone says exactly what the desktop says. `diff` is the
  // phone's `sessionWorktreeDiff()` shape.
  function diffCountTitle(diff) {
    return title({
      n: diff.unmergedCommits,
      head: { branch: diff.branch, oid: diff.headOid },
      base: diff.baseRef,
      repoRoot: diff.repoRoot,
      foreignOf: diff.foreignOf,
      patchEquivalence: diff.patchEquivalence,
      home: diff.home,
    });
  }

  // The amber attention badge's STATUS, built from a SessionWorkspaceTracking `present()` view. This
  // is the pooled logic the desktop `workspaceTrackingAttentionStatus` used to carry inline: a
  // matching, fresh, known row (or null); a missing count stays null and never makes the badge
  // appear; the operands and the foreign-checkout path the title then names.
  function attentionFromView(view) {
    if (!view || !view.matching || view.state !== 'known' || view.freshness !== 'fresh' || !view.branch.ref) return null;
    const trackedDirtyFiles = count(view.counts.trackedDirtyPaths);
    const patches = view.comparison.kind === 'patches' ? count(view.comparison.count) : null;
    const mergeContent = view.comparison.kind === 'merge-content';
    if (!(trackedDirtyFiles > 0) && !(patches > 0) && !mergeContent) return null;
    const integration = view.git.integration || {};
    return {
      needsAttention: true,
      branch: view.branch.ref,
      trackedDirtyFiles,
      unmergedCommits: patches,
      netContentDiffers: integration.mergeEffect !== 'unchanged',
      mergeContent,
      baseRef: view.comparison.baseRef || integration.baseRef || null,
      repoRoot: view.comparison.repoRoot || integration.repoRoot || null,
      ownRepoRoot: view.ownRepoRoot || null,
      home: view.home || null,
      headOid: view.headOid || null,
      patchEquivalence: view.comparison.patchEquivalence !== false,
    };
  }

  // The badge's WHOLE tooltip from one place, so the desktop and the phone cannot drift. The count
  // line is `title()`; non-count clauses (tracked-dirty files, "merging changes nothing", merge
  // content) ride after it joined with ', ', then the count line and that group are joined with ' · '.
  // With neither a count line nor a clause the caller's `branch` still names the chip.
  function badgeTitle({ n, head, base, repoRoot, ownRepoRoot, patchEquivalence, home, dirty, netDiffers, mergeContent, branch } = {}) {
    const c = count(n);
    const extras = [];
    if (count(dirty) > 0) extras.push(`${dirty} tracked dirty file${dirty === 1 ? '' : 's'}`);
    if (c !== null && c > 0 && netDiffers === false) extras.push('merging changes nothing (already integrated/superseded — safe to clean up)');
    if (mergeContent) extras.push('merge content differs relative to configured base');
    const foreignOf = typeof ownRepoRoot === 'string' && ownRepoRoot && repoRoot && ownRepoRoot !== repoRoot ? ownRepoRoot : null;
    const countLine = c !== null ? title({ n: c, head, base, repoRoot, foreignOf, patchEquivalence, home }) : '';
    return [countLine, extras.join(', ')].filter(Boolean).join(' · ') || (branch ? `${branch}: changes not on main` : '');
  }

  const api = Object.freeze({ count, title, firstKnownCount, diffCountTitle, attentionFromView, badgeTitle });
  // A classic <script>: `window` in the browser (=== globalThis), and the context global under a
  // bare vm context (node tests). `module.exports` (the same object) is how node tests require it.
  const root = typeof window !== 'undefined' ? window : globalThis;
  root.CTMGitCountText = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();

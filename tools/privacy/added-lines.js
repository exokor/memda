'use strict';

// tools/privacy/added-lines.js — the added-lines ("mask") helper for a diff.
//
// The privacy engine has two questions to answer about a path it is judging:
//
//   * is this path OSS-routed? (that decides WHICH checks may report a finding)
//   * which LINES of it are new? (that decides WHERE a credential-only check may look)
//
// This module answers the second one, and nothing else. It was `parseAddedLines`, a private helper of
// the export's sync module; it moved here because the ENGINE needs it (the export tooling stays in tools
// and is not exported, tools/privacy/** is, and a destination tree has no export tooling at all).
//
// The move is a MOVE: `parseAddedLines` below is that function, unchanged, so the export `sync`'s
// `checkWorktree` still answers exactly what it answered before. The export's checks module keeps
// its own copy for its own caller (the export's scan module); the engine never reaches into it.
//
// ------------------------------------------------------------------------------------------------
// The mask, in one paragraph
//
// A staged or working-tree scan is judged against a PARENT: the text that is new is the text whose
// 1-based line number git reports as added against EVERY parent (the intersection -- a merged line
// has to be new against both sides of the merge to be new at all). Lines that are not new are
// replaced by the empty string, keeping the newlines, so every line number the report names is still
// the line number in the file the reader is looking at. A path a parent does not carry is "all lines
// added" for that parent; a path whose diff git cannot express in lines at all (a BINARY change) is
// reported as `null`, which means "unreadable -- scan the whole file": a narrowing that can make a
// scan read LESS than the file must fail closed, never silently empty a file out.
//
// Which paths a caller masks belongs to the caller, not here:
//   hooks (`--staged`): every path (a commit is judged by what it adds, whatever it adds to)
//   gate / train (`--changed-from`, `--working-tree`): the non-OSS paths only
//   export, `--rev`, `--history`, `--tree`: no mask at all (the scan is of published content already)

const fs = require('node:fs');
const path = require('node:path');
const { git, gitText } = require('./git-plumbing');

/** A unified-diff hunk header; capture 1 is the first line number in the NEW file. */
const HUNK_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
/** A block git prints INSTEAD of hunks when it cannot express the change in lines. */
const UNREADABLE_BLOCK_RE = /^(?:Binary files .* differ|GIT binary patch)$/;

/**
 * Parse `git diff -U0` / `git log -p -U0` text into `[{path, added: [{line, text}]}]`, one entry per
 * file, in diff order. Commit boundaries are the caller's business. (Moved verbatim from
 * the export's sync module, where it was private; `text` is the line without its leading `+`.)
 */
function parseAddedLines(diffText) {
  const files = [];
  let cur = null;
  let next = 0;
  let prev = '';
  for (const l of diffText.split('\n')) {
    const header = prev.startsWith('--- ') && l.startsWith('+++ ');
    prev = l;
    if (l.startsWith('diff --git ')) { cur = null; continue; }
    if (header) {
      const p = l.slice(4);
      cur = p === '/dev/null' ? null : { path: p.replace(/^b\//, ''), added: [] };
      if (cur) files.push(cur);
      continue;
    }
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { next = Number(h[1]); continue; }
    if (!cur) continue;
    if (l.startsWith('+')) { cur.added.push({ line: next, text: l.slice(1) }); next += 1; }
  }
  return files;
}

/**
 * The added lines of ONE unified diff, as `Map<path, Set<number> | null>` (1-based NEW-file numbers).
 *
 * `null` for a path means the diff names it but cannot say which lines changed (a binary change); a
 * caller must scan that whole file. The whole function returns `null` -- "this diff cannot be
 * trusted, mask nothing" -- when a path could not be read out of it: git QUOTES a path that carries
 * a `"` or a control character, and a path this module reads wrong could stop protecting a file. The
 * diff therefore has to be produced with `-c core.quotePath=false` (non-ASCII paths stay literal).
 *
 * A block with no `+++` header changed no line's content (a mode change), so it contributes an EMPTY
 * set: its text is not new.
 */
function addedLinesByPath(diffText) {
  const out = new Map();
  let pending = null; // the block's new-side path, from `diff --git`
  let cur = null; // the path whose hunks are being read, from `+++`
  let binary = false;
  let next = 0;
  let prev = '';
  const closeBlock = () => {
    if (pending !== null && cur === null && !binary) out.set(pending, new Set());
    pending = null;
    cur = null;
    binary = false;
  };
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      closeBlock();
      if (line.includes('"')) return null;
      const rest = line.slice('diff --git '.length);
      const sep = rest.indexOf(' b/');
      if (sep === -1) return null;
      // `--no-renames` must already have turned a rename into a delete and an add; an a-side and a
      // b-side that differ mean this diff is not the shape this module reads.
      if (rest.slice(0, sep).replace(/^a\//, '') !== rest.slice(sep + 3)) return null;
      pending = rest.slice(sep + 3);
      out.set(pending, null); // unreadable until a `+++` header proves the hunks parse
      prev = line;
      continue;
    }
    const header = prev.startsWith('--- ') && line.startsWith('+++ ');
    prev = line;
    if (header) {
      const spec = line.slice(4);
      if (spec.includes('"')) return null;
      cur = spec === '/dev/null' ? null : spec.replace(/^b\//, '');
      if (cur !== null) {
        pending = cur;
        out.set(cur, new Set());
      }
      continue;
    }
    if (UNREADABLE_BLOCK_RE.test(line)) { binary = true; continue; }
    const hunk = HUNK_RE.exec(line);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (cur === null) continue;
    if (line.startsWith('+')) { out.get(cur).add(next); next += 1; } else if (line.startsWith(' ')) next += 1;
  }
  closeBlock();
  return out;
}

/**
 * The lines of `repoPath` that are new against EVERY diff in `diffs`, as a
 * `Set<number>`; `null` means "do not mask this path -- the answer cannot be computed", which is what
 * an unreadable (`null`) or untrusted diff, or an empty parent list (the initial commit, where every
 * line is new), must produce.
 */
function addedLinesAcrossParents(diffs, repoPath) {
  let out = null;
  for (const diff of diffs) {
    if (diff === null) return null;
    const added = diff.has(repoPath) ? diff.get(repoPath) : new Set();
    if (added === null) return null;
    out = out === null ? added : new Set([...out].filter((line) => added.has(line)));
  }
  return out;
}

/**
 * `text` with every line whose 1-based number is not in `addedSet` replaced by the empty string.
 * Newlines are kept, so the text has exactly as many lines as before and a reported line number still
 * points at the same line. Multi-line shapes (a PEM block) are unaffected: a block that was added is
 * added in full. Returns `text` unchanged when `addedSet` covers everything or is `null`.
 */
function maskToAddedLines(text, addedSet) {
  if (text === '' || addedSet === null) return text;
  return text.split('\n').map((line, index) => (addedSet.has(index + 1) ? line : '')).join('\n');
}

/** The `MERGE_HEAD` parents of the merge in progress, one sha per line (`[]` when there is none). */
function mergeHeadParents(gitDir) {
  const file = path.join(gitDir, 'MERGE_HEAD');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').map((line) => line.trim()).filter((line) => line !== '');
}

/** The sha `HEAD` resolves to, or `null` on an unborn branch (the initial commit, which has no parent). */
function headCommit(repo, opts = {}) {
  // `git()`'s `allowFail` form returns the RESULT, not its stdout: `gitText` would stringify that
  // object (`"[object Object]"`), whose `.status` is undefined -- so this asked "did it succeed?"
  // of a string, always answered "no", answered `null`, and made BOTH masks a silent no-op (the
  // staged scan judged whole blobs again, and a non-OSS path in a working-tree scan was read in
  // full). `--verify --quiet` exits non-zero on an unborn branch, which is the case this reads.
  const result = git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { ...opts, allowFail: true });
  return result.status === 0 ? result.stdout.toString().trim() : null;
}

/**
 * The parents a `--staged` tree is judged against: `HEAD` (the first parent, which is what
 * `HEAD` is during a merge) followed by every `MERGE_HEAD` sha. An unborn branch has no parent at
 * all, and returns `[]` -- every line is new. The index is read through `indexFile`, so a caller
 * committing an alternate index reads the metadata of the same index it is scanning.
 */
function stagedParents(repo, opts = {}) {
  const head = headCommit(repo, opts);
  if (head === null) return [];
  const gitDir = gitText(repo, ['rev-parse', '--absolute-git-dir'], opts).trim();
  return [head, ...mergeHeadParents(gitDir)];
}

module.exports = {
  parseAddedLines, addedLinesByPath, addedLinesAcrossParents, maskToAddedLines,
  mergeHeadParents, headCommit, stagedParents,
};

'use strict';

// Review Hub statusV2. git-utils.js is at its file-size-lint
// ceiling, so this module carries the parser + the one status command the hub path is
// allowed to run, and is injected with git-utils.js's own `git(cwd, args)` runner instead
// of require()'ing git-utils.js back (which would be a needless second module reference
// to the same runner git-utils.js already has in scope).
//
// Parse `git --no-optional-locks status --porcelain=v2 -z --branch --untracked-files=all`
// output.
// Records are NUL-separated; a rename record ('2 ') is followed by a bare origPath record
// that matches no prefix below and is simply ignored (the '2 ' record itself already
// carries the change/count). '? ' records are untracked files — counted into `untracked`
// and listed (first 200, git's -uall order) in `untrackedPaths`, but deliberately kept OUT
// of `changed`/`staged`/`unstaged`/`entries`, which stay tracked-only.
function parseStatusPorcelainV2(out) {
  const records = String(out || '').split('\0');
  let branch = '';
  let branchOid = null;
  let checkoutKind = null;
  let unborn = false;
  let upstream = '';
  let ahead = 0;
  let behind = 0;
  let staged = 0;
  let unstaged = 0;
  let conflicts = 0;
  let untracked = 0;
  const entries = [];
  const untrackedPaths = [];
  // wtSig: sha1 hex over every non-'#' record joined with '\0'. The '# branch.*'
  // header records are excluded because branch.head/oid (and ahead/behind) are not a
  // working-tree signal — only the change records are. This is the signature the
  // workTree refresh compares, so a plain edit/create that never moves the git-dir
  // status_key still shows up here.
  const sigRecords = [];
  for (let index = 0; index < records.length; index += 1) {
    const rec = records[index];
    if (!rec) continue;
    if (!rec.startsWith('#')) sigRecords.push(rec);
    if (rec.startsWith('# branch.head ')) {
      const head = rec.slice('# branch.head '.length).trim();
      if (head === '(detached)') {
        checkoutKind = 'detached';
      } else {
        branch = head;
        checkoutKind = 'branch';
      }
    } else if (rec.startsWith('# branch.oid ')) {
      const oid = rec.slice('# branch.oid '.length).trim();
      branchOid = oid === '(initial)' ? null : oid || null;
      if (oid === '(initial)') unborn = true;
    } else if (rec.startsWith('# branch.upstream ')) {
      upstream = rec.slice('# branch.upstream '.length).trim();
    } else if (rec.startsWith('# branch.ab ')) {
      const m = rec.match(/\+(-?\d+)\s+-(-?\d+)/);
      if (m) {
        ahead = parseInt(m[1], 10) || 0;
        behind = parseInt(m[2], 10) || 0;
      }
    } else if (rec.startsWith('1 ') || rec.startsWith('2 ') || rec.startsWith('u ')) {
      const parts = rec.split(' ');
      const xy = parts[1] || '';
      // Fixed field counts per porcelain v2 record type: '1' has 9 fields (path @ 8),
      // '2' (rename/copy) has 10 (path @ 9, origPath is a separate NUL record), 'u' has
      // 11 (path @ 10).
      const pathIndex = rec.startsWith('1 ') ? 8 : rec.startsWith('2 ') ? 9 : 10;
      const relPath = parts.slice(pathIndex).join(' ');
      const entry = { path: relPath, xy, kind: rec[0] };
      // A type-2 rename/copy ALWAYS owns the immediately following NUL record.
      // Its origin can itself begin with `1 ` or `# `, so never reinterpret it.
      if (rec.startsWith('2 ')) entry.origPath = records[++index] ?? '';
      entries.push(entry);
      if (xy[0] && xy[0] !== '.') staged++;
      if (xy[1] && xy[1] !== '.') unstaged++;
      if (rec.startsWith('u ')) conflicts++;
    } else if (rec.startsWith('? ')) {
      // Untracked ('? '): counted and listed, never a tracked entry. The path list is
      // bounded at 200 (MAX_UNTRACKED_DIFF_FILES in lib/review-untracked-diff.js — the
      // same cap the review diff uses); the COUNT is unbounded so fileCount stays truthy.
      untracked++;
      if (untrackedPaths.length < 200) untrackedPaths.push(rec.slice(2));
    }
  }
  const checkout = checkoutKind ? {
    kind: unborn ? 'unborn' : checkoutKind,
    ref: checkoutKind === 'detached' ? null : branch ? `refs/heads/${branch}` : null,
    branch: checkoutKind === 'detached' ? null : branch || null,
    oid: branchOid,
  } : null;
  const wtSig = require('crypto').createHash('sha1').update(sigRecords.join('\0')).digest('hex');
  return { branch, branchOid, checkout, upstream, ahead, behind, changed: entries.length, staged, unstaged, conflicts, entries, untracked, untrackedPaths, wtSig };
}

// Factory: takes the host's `git(cwd, args)` runner and returns the bound status function
// plus the pure parser (exposed for direct unit testing).
module.exports = function createGitStatusV2(git) {
  // Review Hub statusV2: the ONLY status command on the hub path. `--no-optional-locks`
  // avoids taking the index.lock a concurrent git command (e.g. the user's own `git add`)
  // might hold. `--untracked-files=all` now enumerates untracked files
  // one by one so the card's fileCount matches the review diff's file list; we measured
  // the added cost at +0–0.12 s across 10 local repos, and `-uall` (not `-unormal`) is
  // required because `-unormal` collapses a new directory into a single `d/` record.
  async function statusPorcelainV2(cwd) {
    const out = await git(cwd, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']);
    return parseStatusPorcelainV2(out);
  }
  return { statusPorcelainV2, parseStatusPorcelainV2 };
};

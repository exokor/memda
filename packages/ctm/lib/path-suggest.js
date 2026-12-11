'use strict';

// Live filesystem folder autocomplete for the New-Session path picker.
//
// The picker historically only suggested folders CTM already knew about (Claude
// projects, recent/active sessions, worktrees) — so typing the name of a real
// folder you'd never opened a session in surfaced nothing. These pure helpers turn
// a typed string into "which directory do I list, and which entries match", so the
// HTTP layer can readdir the parent and the client can render real folders + a
// "create new folder" affordance. Pure + injectable (no fs) so it is unit-testable.

const path = require('path');

// Split a typed path into the directory to list and the partial last segment to
// match. Mirrors how a shell completes a path:
//   "~/tr"        -> { dir: <home>,        segment: "tr"  }   (complete under ~)
//   "~/work/"     -> { dir: <home>/work,   segment: ""    }   (list the dir itself)
//   "/etc/ho"     -> { dir: "/etc",        segment: "ho"  }
//   "tr"          -> { dir: <home>,        segment: "tr"  }   (bare name → search home)
// A bare relative parent ("foo/ba") resolves against home so suggestions stay anchored.
function parseTypedPath(typed, home) {
  const H = String(home || '');
  let raw = String(typed == null ? '' : typed).trim();
  if (!raw) return { dir: H, segment: '' };

  // Bare "~" / "~/" means "list home" — short-circuit before path splitting so the
  // home dir itself isn't split into /Users + <user>.
  if (raw === '~' || raw === '~/') return { dir: H, segment: '' };
  // Expand a leading "~/..." to the home directory.
  if (raw.startsWith('~/')) raw = H + raw.slice(1);

  let dir;
  let segment;
  if (!raw.includes('/')) {
    // Bare name with no separator — treat it as a fuzzy search under home.
    dir = H;
    segment = raw;
  } else if (raw.endsWith('/')) {
    dir = raw.slice(0, -1) || '/';
    segment = '';
  } else {
    dir = path.dirname(raw);
    segment = path.basename(raw);
  }
  // Anchor a still-relative dir against home so we never readdir the server cwd.
  if (!path.isAbsolute(dir)) dir = path.join(H, dir);
  return { dir, segment };
}

// Rank + filter directory names against the partial segment. Case-insensitive;
// prefix matches sort before mid-string (substring) matches, then alphabetical.
// Hidden entries (dot-dirs) are excluded unless the user explicitly typed a dot.
function matchDirEntries(names, segment, opts) {
  const limit = (opts && opts.limit) || 50;
  const seg = String(segment || '').toLowerCase();
  const wantHidden = seg.startsWith('.');
  const scored = [];
  for (const raw of names || []) {
    const name = String(raw == null ? '' : raw);
    if (!name || name === '.' || name === '..') continue;
    if (!wantHidden && name.startsWith('.')) continue;
    if (!seg) { scored.push({ name, rank: 0 }); continue; }
    const lower = name.toLowerCase();
    const idx = lower.indexOf(seg);
    if (idx < 0) continue;
    scored.push({ name, rank: idx === 0 ? 0 : 1 });
  }
  scored.sort((a, b) => (a.rank - b.rank) || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map((s) => s.name);
}

// Compose absolute suggestion paths under dir for the matched names.
function buildSuggestions(dir, names) {
  return (names || []).map((name) => ({ name, path: path.join(dir, name) }));
}

// --- SEC-15: allowed-root containment ---------------------------------------
// The picker's real sink is the filesystem read, so the limit lives with it: every
// directory we readdir/stat must resolve INSIDE one of the allowed roots (HOME plus
// every registered project root). Containment is compared by path SEGMENTS via
// path.relative — `/srv/u2` is NOT inside `/srv/u`, which a raw string prefix test
// gets wrong. `fs` is injected so this stays pure and unit-testable.

// The kernel-real path of `target`, or of its nearest existing ancestor when it does
// not exist yet (a folder the user is about to create still gets a verdict).
// `realpath(p)` returns the resolved path, or null when p does not exist.
function realpathOfNearestExisting(target, realpath) {
  let candidate = path.resolve(String(target == null ? '' : target));
  for (;;) {
    const real = realpath(candidate);
    if (real) return real;
    const parent = path.dirname(candidate);
    if (parent === candidate) return null;
    candidate = parent;
  }
}

// True when `target` (already resolved) is `root` itself or a descendant of it.
function isPathInside(root, target) {
  const r = String(root == null ? '' : root);
  const t = String(target == null ? '' : target);
  if (!r || !t) return false;
  if (r === t) return true;
  const rel = path.relative(r, t);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isWithinAnyRoot(target, roots) {
  return (Array.isArray(roots) ? roots : []).some((root) => isPathInside(root, target));
}

// The verdict for one candidate path. `roots == null` means "no limit" — the owner's
// explicit browse-elsewhere request. An EMPTY list (not even HOME resolved) FAILS
// CLOSED: nothing is inside it, and "Browse elsewhere…" (roots == null) stays the
// explicit way out.
function pathWithinRoots(candidate, roots, realpath) {
  if (roots == null) return { allowed: true, resolved: null };
  if (!Array.isArray(roots) || roots.length === 0) return { allowed: false, resolved: null };
  const resolved = realpathOfNearestExisting(candidate, realpath);
  return { allowed: !!resolved && isWithinAnyRoot(resolved, roots), resolved };
}

// realpath every root, drop the unresolvable ones, de-duplicate. Order is preserved.
function normalizeRoots(paths, realpath) {
  const out = [];
  for (const candidate of paths || []) {
    if (!candidate) continue;
    const real = realpath ? realpath(candidate) : null;
    if (real && out.indexOf(real) === -1) out.push(real);
  }
  return out;
}

// The whole guarded listing, in one place so the HTTP sink and its test share it.
// input: { query, home, roots, realpath, fs:{readdirSync,statSync} }
// Returns the exact payload fields the /api/path-suggest route answers with.
function suggestPaths(input = {}) {
  const home = String(input.home == null ? '' : input.home);
  const query = String(input.query == null ? '' : input.query);
  const roots = Array.isArray(input.roots) ? input.roots : null;
  const realpath = typeof input.realpath === 'function' ? input.realpath : (() => null);
  const fsImpl = input.fs || {};
  const readdirSync = typeof fsImpl.readdirSync === 'function' ? fsImpl.readdirSync : null;
  const statSync = typeof fsImpl.statSync === 'function' ? fsImpl.statSync : null;
  const { dir, segment } = parseTypedPath(query, home);

  let outsideRoots = false;
  let entries = [];
  let parentExists = false;
  if (!pathWithinRoots(dir, roots, realpath).allowed) {
    // The directory itself resolves outside every allowed root: list nothing.
    outsideRoots = true;
  } else if (readdirSync && statSync) {
    try {
      const dirents = readdirSync(dir, { withFileTypes: true });
      parentExists = true;
      const names = [];
      for (const d of dirents) {
        if (d.isDirectory()) { names.push(d.name); continue; }
        if (!d.isSymbolicLink()) continue;
        const child = path.join(dir, d.name);
        try {
          if (!statSync(child).isDirectory()) continue;
          // A symlinked directory whose TARGET escapes the roots is not offered —
          // otherwise the picker becomes a doorway to any tree on the machine.
          if (!pathWithinRoots(child, roots, realpath).allowed) continue;
          names.push(d.name);
        } catch {
          // expected: a broken/unreadable symlink is simply not a suggestion
        }
      }
      entries = buildSuggestions(dir, matchDirEntries(names, segment, { limit: 50 }));
    } catch {
      // expected: ENOENT/EACCES on the parent → no entries; the client offers "create"
    }
  }

  // Does the exact typed path already exist as a directory? Drives create-vs-open.
  // A path outside the roots is never probed at all.
  let typedExists = false;
  const expanded = query.trim().replace(/^~(?=$|\/)/, home);
  if (expanded) {
    if (!pathWithinRoots(expanded, roots, realpath).allowed) {
      outsideRoots = true;
    } else {
      try {
        typedExists = statSync ? statSync(expanded).isDirectory() : false;
      } catch {
        // expected: the typed path does not exist yet (the client offers "create")
      }
    }
  }

  return { dir, segment, parentExists, typedExists, entries, outside_roots: outsideRoots };
}

module.exports = {
  parseTypedPath,
  matchDirEntries,
  buildSuggestions,
  realpathOfNearestExisting,
  isPathInside,
  isWithinAnyRoot,
  pathWithinRoots,
  normalizeRoots,
  suggestPaths,
};

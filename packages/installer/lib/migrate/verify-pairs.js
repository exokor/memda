'use strict';

// THE VERIFIER'S PATH PAIRS, re-implemented from the passed data (AC-M3b).
//
// `verify.js` must not require maps.js (or any other migrator module): it re-implements every map from
// ../brand.js's data and from the run's own plan result, so a bug on the migrator's side surfaces as a
// MISMATCH instead of being reproduced. Its path map is the one piece of that rule with enough moving
// parts to have its own file, which is also what keeps verify.js inside the repository's file-size cap
// (`bin/file-size-cap-and-mechanical-splitter`).
//
// This module is a LEAF sibling of verify.js, in the same family as `nested-sqlite.js`: node builtins
// only, no migrator module, no brand literal (every brand name arrives as data -- `legacy`/`current`
// from ../brand.js and `mapName`, the caller's own value map).
//
// The chain, in the order the engine applies it (maps.js `buildPathMaps`) and therefore the order the
// verifier must expect:
//
//   1. the rehearsal's `--path-alias <old>=<new>` prefixes, longest first;
//   2. the ONE-SESSIONS-DIRECTORY move (sessions-consolidate.js): a transcript carried under
//      `<source home>/<legacy home dir>/live-data|data/sessions/**` is written at
//      `<target home>/<current home dir>/sessions/**`;
//   3. the PINNED-DIRECTORY adoption (pinned-dir-adopt.js): a file the file step carried from
//      `<source home>/<legacy home dir>/live-data/<rel>` to `<target home>/<current home
//      dir>/data/<rel>` -- for the families and files the plan's `paths` descriptor names, and for
//      nothing else;
//   4. the ARCHIVE class (files.js `archiveDst`/ARCHIVE_DIR_NAME, round 6): a file the file step
//      carried to `<target home>/<current home dir>/legacy-archive/<its source-relative path>` -- for
//      the entries the plan's `archivePaths` descriptor names, and for nothing else;
//   5. the brand home pair `<source home>/<legacy home dir>` -> `<target home>/<current home dir>`,
//      which catches everything else, including the pinned and archived paths the plan did not move.
//
// Every source prefix is matched at a path boundary (`(?=/|$|[^A-Za-z0-9._-])`), so
// `<...>/live-data-sessions` never matches; the sessions pairs, the pinned pairs and the archive pairs
// are sorted longest-first, so a shorter prefix never swallows a longer sibling.

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function trimTrailingSlashes(p) {
  return String(p).replace(/\/+$/, '');
}

// The two source directories the ONE-SESSIONS-DIRECTORY move empties, as their own path segments under
// the legacy home; neither is a brand token, so the export renames neither.
const MOVED_SESSIONS_PARENTS = Object.freeze(['live-data', 'data']);
const SESSIONS_DIR_NAME = 'sessions';
// The pinned directory the round-4 adoption carries into `<target>/data` (pinned-dir-adopt.js).
const PINNED_PARENT = 'live-data';
const DATA_DIR_NAME = 'data';

function pathRe(prefix) {
  return new RegExp(`${escapeRegExp(prefix)}(?=/|$|[^A-Za-z0-9._-])`, 'g');
}

// ONE matcher for a whole GROUP of source prefixes that share a root (the pinned-dir and archive moves).
//
// This module may NOT require maps.js (or any migrator module: AC-M3b), so it carries its OWN copy of
// the rule rather than sharing the migrator's. The shape it replaces was one `pathRe(<root>/<rel>)` per
// entry, applied sequentially longest-source-first: a real split-layout home holds thousands of pinned
// files and archive descriptors, so every path-class cell compiled thousands of DISTINCT RegExps, each
// tiered to native code, and the plan died of CODE-SPACE exhaustion (the migrator's own report names the
// crash). This matcher compiles NO RegExp and is O(1) in the entry count: `bases` are the group's root
// prefixes, each with the DESTINATION root it maps to, and `entries` are `{ rel, dest }` pairs whose
// replacement is `<base.dest>/<entry.dest>` -- the exact string the old pair produced.
//
// The output is byte-identical to the sequential `applyPairs` the per-entry list produced: scan the
// text left to right; at the earliest occurrence of a root take the LONGEST `rel` that matches there
// under the SAME boundary `pathRe` required (the next character is `/`, the end of the text, or a
// character outside `[A-Za-z0-9._-]`); substitute the replacement literally (a `$` in a path is copied,
// never read as a replacement pattern). A position no entry matches is left as it was.
function makePrefixGroupMap(bases = [], entries = []) {
  const roots = bases.filter((base) => base && typeof base.root === 'string' && base.root);
  const byLength = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.rel !== 'string' || !entry.rel || typeof entry.dest !== 'string') continue;
    const length = entry.rel.length;
    let table = byLength.get(length);
    if (!table) { table = new Map(); byLength.set(length, table); }
    // The FIRST entry of a given source wins, exactly as the first pair of the old stable sort did.
    if (!table.has(entry.rel)) table.set(entry.rel, entry.dest);
  }
  const lengths = [...byLength.keys()].sort((a, b) => b - a);
  if (!roots.length || !lengths.length) return null;
  const isBoundary = (ch) => ch === undefined || ch === '/' || !/[A-Za-z0-9._-]/.test(ch);
  return function mapPrefixGroup(text) {
    if (typeof text !== 'string' || !text) return text;
    const nextAt = roots.map(({ root }) => text.indexOf(root, 0));
    let out = '';
    let i = 0;
    for (;;) {
      let at = -1;
      let rootIndex = -1;
      for (let k = 0; k < roots.length; k += 1) {
        const p = nextAt[k];
        if (p !== -1 && (at === -1 || p < at)) { at = p; rootIndex = k; }
      }
      if (at === -1) return out + text.slice(i);
      const { root, dest } = roots[rootIndex];
      const relStart = at + root.length + 1;
      let chosen = null;
      if (text[at + root.length] === '/') {
        for (const length of lengths) {
          const rel = text.slice(relStart, relStart + length);
          if (rel.length === length && byLength.get(length).has(rel) && isBoundary(text[relStart + length])) {
            chosen = { length, dest: byLength.get(length).get(rel) };
            break;
          }
        }
      }
      if (chosen) {
        out += text.slice(i, at) + dest + '/' + chosen.dest;
        i = relStart + chosen.length;
      } else {
        out += text.slice(i, at + 1);
        i = at + 1;
      }
      for (let k = 0; k < roots.length; k += 1) {
        if (nextAt[k] < i) nextAt[k] = text.indexOf(roots[k].root, i);
      }
    }
  };
}

// The sessions move's pairs: the two source parents (`live-data/sessions`, `data/sessions`) -> the one
// `<target>/sessions`, in both spellings. A handful of pairs, kept as they were. `rel` is the
// source-relative prefix; `destRel` is the DESTINATION-relative path it is rewritten to (it differs
// from `rel` here, dropping the source parent), brand-mapped segment by segment through the caller's
// own value map.
function homePairs({ legacy, current, fromHome, toHome, rel, destRel, mapName = null }) {
  const map = typeof mapName === 'function' ? mapName : (name) => name;
  const mapped = String(destRel).split('/').map((segment) => map(segment)).join('/');
  return [
    [pathRe(`${trimTrailingSlashes(fromHome)}/${legacy.homeDirName}/${rel}`), `${trimTrailingSlashes(toHome)}/${current.homeDirName}/${mapped}`],
    [pathRe(`~/${legacy.homeDirName}/${rel}`), `~/${current.homeDirName}/${mapped}`],
  ];
}

// The PINNED-DIRECTORY group descriptor: `bases` are the source home roots (`<fromHome>/<legacy home
// dir>` and the `~` spelling) with their destination roots, and each entry's `rel` is `live-data/<name>`
// with the destination `data/<mapped name>` -- the same move the migrator's map makes. NEVER one RegExp
// per family/file (see makePrefixGroupMap).
function pinnedGroups({ legacy, current, fromHome, toHome, paths, mapName = null }) {
  const map = typeof mapName === 'function' ? mapName : (name) => name;
  const dataDest = (rel) => `${DATA_DIR_NAME}/${String(rel).split('/').map((segment) => map(segment)).join('/')}`;
  const entries = [
    ...(paths.families || []).map((name) => ({ rel: `${PINNED_PARENT}/${name}`, dest: dataDest(name) })),
    ...(paths.files || []).map((rel) => ({ rel: `${PINNED_PARENT}/${rel}`, dest: dataDest(rel) })),
  ];
  return {
    bases: [
      { root: `${trimTrailingSlashes(fromHome)}/${legacy.homeDirName}`, dest: `${trimTrailingSlashes(toHome)}/${current.homeDirName}` },
      { root: `~/${legacy.homeDirName}`, dest: `~/${current.homeDirName}` },
    ],
    entries,
  };
}

// The ARCHIVE group descriptor: one entry per archive descriptor, `rel` its source-relative path and
// `dest` its `dstRel` taken VERBATIM. The destination is the descriptor's own `dstRel`, taken VERBATIM:
// the plan already brand-mapped it (files.js `archiveDst` maps each segment), so re-mapping it here
// would be a second mapping of a value that is already the run's own final spelling.
function archiveGroup({ legacy, current, fromHome, toHome, paths }) {
  const entries = [];
  for (const item of paths || []) {
    const rel = item && typeof item.rel === 'string' ? item.rel : '';
    const dstRel = item && typeof item.dstRel === 'string' ? item.dstRel : '';
    if (!rel || !dstRel) continue;
    entries.push({ rel, dest: dstRel });
  }
  return {
    bases: [
      { root: `${trimTrailingSlashes(fromHome)}/${legacy.homeDirName}`, dest: `${trimTrailingSlashes(toHome)}/${current.homeDirName}` },
      { root: `~/${legacy.homeDirName}`, dest: `~/${current.homeDirName}` },
    ],
    entries,
  };
}

/**
 * The verifier's own `mapPath`, built from the same data the migrator's maps are built from.
 *
 * @param {{ legacy: object, current: object, fromHome?: string, toHome?: string,
 *   pathAliases?: Array<{from: string, to: string}>, paths?: {families?: string[], files?: string[]}|null,
 *   archivePaths?: Array<{rel: string, dstRel: string}>|null, mapName?: function }} options
 *   `paths` is the run's plan result (`files.pinnedDirAdopt.paths`): the top-level names of the pinned
 *   directory whose whole subtree was adopted, plus the per-file relative paths of the families that
 *   were only PARTLY adopted. `archivePaths` is the run's archive descriptor (`files.archivePaths`):
 *   one `{ rel, dstRel }` per entry the plan carried under the archive root, source- and
 *   destination-relative and already brand-mapped. Both are DATA -- this module derives the pairs from
 *   them and never reads the file plan itself.
 * @returns {(text: string) => string}
 */
function makeVerifyPathMap({ legacy, current, fromHome, toHome, pathAliases = null, paths = null, archivePaths = null, mapName = null } = {}) {
  const aliases = [...(pathAliases || [])]
    .sort((a, b) => b.from.length - a.from.length)
    .map((alias) => [pathRe(trimTrailingSlashes(alias.from)), trimTrailingSlashes(alias.to)]);
  const sessionsPairs = (fromHome && toHome ? MOVED_SESSIONS_PARENTS : [])
    .map((parent) => homePairs({
      legacy, current, fromHome, toHome, rel: `${parent}/${SESSIONS_DIR_NAME}`, destRel: SESSIONS_DIR_NAME,
    }))
    .flat()
    .sort((a, b) => b[0].source.length - a[0].source.length);
  const pinnedSpec = fromHome && toHome && paths ? pinnedGroups({ legacy, current, fromHome, toHome, paths, mapName }) : null;
  const pinnedMap = pinnedSpec ? makePrefixGroupMap(pinnedSpec.bases, pinnedSpec.entries) : null;
  const archiveSpec = fromHome && toHome && archivePaths ? archiveGroup({ legacy, current, fromHome, toHome, paths: archivePaths }) : null;
  const archiveMap = archiveSpec ? makePrefixGroupMap(archiveSpec.bases, archiveSpec.entries) : null;
  const brandPairs = fromHome && toHome
    ? [
      [pathRe(`${trimTrailingSlashes(fromHome)}/${legacy.homeDirName}`), `${trimTrailingSlashes(toHome)}/${current.homeDirName}`],
      [pathRe(`~/${legacy.homeDirName}`), `~/${current.homeDirName}`],
    ]
    : [];

  // The BRAND-DIRECTORY stage, this module's own copy of maps.js `brandDirStage`: a non-final segment
  // equal to a brand directory name (the legacy slug, `__<slug>__`) under the target home moves with the
  // brand, as the file step renames that directory (files/parts/02-is-inside.js `childName`).
  const dirRenames = new Map();
  if (toHome && typeof mapName === 'function') {
    for (const name of [legacy.stateDirId, `__${legacy.stateDirId}__`]) {
      const mapped = mapName(name);
      if (typeof mapped === 'string' && mapped && mapped !== name) dirRenames.set(name, mapped);
    }
  }
  // A value under an ARCHIVE entry's own destination keeps its names (the archive class never renames).
  const archiveDests = (archivePaths || []).filter((item) => item && item.archive && typeof item.dstRel === 'string' && item.dstRel).map((item) => item.dstRel);
  const dirRoots = toHome ? [`${trimTrailingSlashes(toHome)}/${current.homeDirName}/`, `~/${current.homeDirName}/`] : [];
  const renameBrandDirs = (t) => {
    const root = dirRenames.size ? dirRoots.find((candidate) => t.startsWith(candidate)) : null;
    if (!root) return t;
    const rest = t.slice(root.length);
    if (archiveDests.some((dest) => rest === dest || rest.startsWith(`${dest}/`))) return t;
    const segments = rest.split('/');
    for (let i = 0; i < segments.length - 1; i += 1) if (dirRenames.has(segments[i])) segments[i] = dirRenames.get(segments[i]);
    return root + segments.join('/');
  };

  return function mapPath(text) {
    if (typeof text !== 'string' || !text) return text;
    let t = text;
    for (const [re, to] of aliases) t = t.replace(re, () => to);
    for (const [re, to] of sessionsPairs) t = t.replace(re, () => to);
    if (pinnedMap) t = pinnedMap(t);
    if (archiveMap) t = archiveMap(t);
    for (const [re, to] of brandPairs) t = t.replace(re, () => to);
    return renameBrandDirs(t);
  };
}

module.exports = { makeVerifyPathMap, MOVED_SESSIONS_PARENTS, SESSIONS_DIR_NAME, PINNED_PARENT, DATA_DIR_NAME };

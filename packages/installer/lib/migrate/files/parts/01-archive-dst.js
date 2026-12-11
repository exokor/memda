'use strict';
const S = require('../state');
const pisInside = require('./02-is-inside');
const fs = require('node:fs');
const path = require('node:path');
const { isAgentSessionName } = require('../../sessions-consolidate');
const DATA_DIR_NAME = 'data';
const ARCHIVE_DIR_NAME = 'legacy-archive';
const NESTED_GLOB_MAX_DEPTH = 6;



// The archive destination of one source-relative path, brand-mapped segment by segment like every
// other name this step writes.
function archiveDst(dstRoot, relFromSource, maps) {
  const segments = String(relFromSource).split('/').filter((segment) => segment && segment !== '.');
  return path.join(dstRoot, ARCHIVE_DIR_NAME, ...segments.map((segment) => maps.mapName(segment)));
}

// One action -> its kind. A column-style object form is `{ rename: true }`, `{ transform: '<id>' }`, or
// `{ copy: true }`. (A symlinked overlay layer used to ride a `{ copy: true, materializeLinks: true }`
// object; replaced it with the string action `translate-overlay`, so the flag and its reader are
// gone.) Any other object shape is refused, exactly as before.
function actionKind(action) {
  if (typeof action === 'string' && S.ACTION_KINDS.has(action) && action !== 'rename' && action !== 'transform') {
    return action;
  }
  if (action && typeof action === 'object') {
    if (action.rename === true) return 'rename';
    if (typeof action.transform === 'string' && action.transform) return 'transform';
    if (action.copy === true) return 'copy';
  }
  throw new Error(`file-classes: unknown action ${JSON.stringify(action)}`);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// One `/`-free glob SEGMENT to regex source: `*` matches any run of non-separator characters, every
// other character is literal (the manifest's globs use `*` only, no `?` and no classes).
function segmentToRegExpSource(segment) {
  let out = '';
  for (const ch of String(segment)) {
    out += ch === '*' ? '[^/]*' : escapeRegExp(ch);
  }
  return out;
}

// The ORIGINAL compiler, kept verbatim for every glob that carries no `**` segment: the manifest's
// globs use `*` only, and here `*` matches ACROSS `/` (it compiles to `.*`). The nested file tails
// depend on that meaning: `data/sessions/*/*.jsonl` is matched against each file's path relative to
// its literal prefix, and `*` crossing `/` is what claims a transcript nested under a session slug
// (`<slug>/<id>/subagents/x.jsonl`) and hands it to the `session-meta-jsonl` transform. Changing that
// would silently fall such a file back to its parent's plain copy.
function legacyGlobToRegExpSource(glob) {
  return String(glob).split('*').map(escapeRegExp).join('.*');
}

// A glob that carries a whole `**` SEGMENT is compiled segment by segment: `**` is zero or more whole
// segments, EXCEPT trailing, where it requires at least one so a pattern like `migrate/**` names the
// entries UNDER `migrate`, never the directory itself. Inside such a glob `*` is exactly one segment.
function starStarGlobToRegExpSource(glob) {
  const segments = String(glob).split('/');
  let source = '';
  for (let i = 0; i < segments.length; i += 1) {
    const last = i === segments.length - 1;
    if (segments[i] === '**') {
      source += last ? '[^/]+(?:/[^/]+)*' : '(?:[^/]+/)*';
      continue;
    }
    source += segmentToRegExpSource(segments[i]);
    if (!last) source += '/';
  }
  return source;
}

// The manifest's globs: a glob with a `**` segment compiles segment-aware (see above); every other
// glob keeps the original meaning, where `*` crosses `/`.
function globToRegExp(glob) {
  let re = S.globCache.get(glob);
  if (!re) {
    const source = String(glob).split('/').includes('**')
      ? starStarGlobToRegExpSource(glob)
      : legacyGlobToRegExpSource(glob);
    re = new RegExp(`^${source}$`);
    S.globCache.set(glob, re);
  }
  return re;
}

function globMatch(glob, name) {
  return globToRegExp(glob).test(String(name));
}

// The size of a planned TRANSFORM source, or null when the source VANISHED between the walk and here (a
// live source rotates its files: the scrollback archive seals `<hour>.rows.jsonl` to `.gz` and unlinks the
// plain part). A vanished file has no size to bound; the copy itself skips and counts it. Only the two
// vanished shapes are tolerated -- any other failure is real and travels out.
function transformSourceSizeOrVanished(file) {
  try {
    return fs.lstatSync(file).size;
  } catch (error) {
    if (pisInside.isVanishedError(error)) return null;
    throw error; // RETHROW: only a vanished source is tolerated
  }
}

// The dotenv transformer's meta for a planned `.env`, or undefined when its source VANISHED since the
// walk (same rule: the copy skips and counts it, and `retiredEnvRenamed` reads a missing meta as
// "nothing renamed"). Only the vanished shapes are swallowed.
function dotenvMetaOrVanished(entry, maps) {
  try {
    return pisInside.runTransformer('dotenv', fs.readFileSync(entry.src, 'utf8'), maps).meta;
  } catch (error) {
    if (pisInside.isVanishedError(error)) return undefined;
    throw error; // RETHROW: only a vanished source is tolerated
  }
}

function readdirIfExists(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return []; // HANDLE: an absent home or data dir has no entries
    throw error; // RETHROW: any other readdir failure must not be read as "nothing to migrate"
  }
}

// The declared action for one source entry, or null when nothing classifies it.
function resolveAction(classes, area, name, maps) {
  const mapped = maps.mapName(name);
  const table = (classes && classes[area]) || {};
  if (Object.prototype.hasOwnProperty.call(table, mapped)) return table[mapped];
  for (const pattern of (classes && classes.patterns) || []) {
    if (pattern.in && pattern.in !== area) continue;
    if (globMatch(pattern.match, mapped)) return pattern.action;
  }
  return null;
}

// The sidecars of a database the ENGINE migrates (`databaseSidecars` /
// `excludeMigratedDatabase`) moved to pinned-dir-adopt.js with the rest of the pinned-data-dir family;
// this file imports them above. `brainPlan` below is their other caller.

// The ENGINE owns the brain. `brain` is what layout-source resolved —
// `{ path, identityPath, carried }`, every entry an absolute SOURCE path:
//   * `path` — the chosen brain file. It is the only thing the engine migrates, so it is (a) planned
//     as a `db` entry wherever it lives (it need not be a top-level entry of <home>/data), and
//     (b) EXCLUDED from any directory copy, so the real brain is never also byte-copied unconverted.
//     Its `-wal`/`-shm` ride the same exclusion (the engine reads the source through SQLite).
//   * `identityPath` — the brain identity file, read from the BRAIN dir: when it lives
//     inside a copied directory (live-data/) it becomes its own `transform` entry, excluded from the copy.
//   * `carried` — candidates the run does NOT migrate (a 0-byte leftover, or the brain --brain-source
//     did not pick). They are carried as bytes, never converted, and never overwrite the migrated
//     brain: a carried file whose natural target IS the brain target is written beside it as `<name>.carried`.
function brainPlan({ brain, dstRoot, srcRoot, maps, entries }) {
  const excludes = new Set();
  const carried = [];
  if (!brain || (!brain.path && !brain.identityPath)) {
    return { excludes, carried, extraEntries: [] };
  }
  const rel = (file) => path.relative(srcRoot, file);
  const topLevelDirs = new Set([srcRoot, path.join(srcRoot, DATA_DIR_NAME)]);
  const isTopLevel = (file) => topLevelDirs.has(path.dirname(file));
  const mapped = (file) => maps.mapName(path.basename(file));
  // WHERE THE BRAIN SET LANDS: beside the TARGET brain, i.e. `<target>/data/<mapped name>`, whatever
  // the SOURCE layout. The engine writes every migrated database to `<target>/data/<mapped name>`
  // (index.js `runTransformDbsStep`, `MAP-DB-TARGET`), so mirroring the source-relative directory
  // (`<target>/live-data/...`, the split layout) would leave the identity file where the boot does
  // not look -- `identity_file_missing` -> clone_detected (packages/shared/host-identity.js:138). `db` entries
  // are routed by the engine and never written by this step; only the identity transform's dst matters
  // here, and it must be the path the boot reads (`<dataDir>/<brain identity file>`).
  const dstOf = (file) => path.join(dstRoot, DATA_DIR_NAME, mapped(file));

  const brainPath = brain.path ? path.resolve(brain.path) : null;
  const identityPath = brain.identityPath ? path.resolve(brain.identityPath) : null;
  const extraEntries = [];
  if (brainPath) {
    S.excludeMigratedDatabase(excludes, brainPath);
    if (!isTopLevel(brainPath) && !entries.has(brainPath)) {
      extraEntries.push({ area: 'brain', name: path.basename(brainPath), src: brainPath, dst: dstOf(brainPath), action: 'db' });
    }
  }
  if (identityPath) {
    excludes.add(identityPath);
    if (!isTopLevel(identityPath) && !entries.has(identityPath)) {
      extraEntries.push({
        area: 'brain',
        name: path.basename(identityPath),
        src: identityPath,
        dst: dstOf(identityPath),
        action: { transform: 'brain-identity-json' },
      });
    }
  }
  // A candidate the run does NOT migrate (a 0-byte leftover, or the brain --brain-source did not
  // pick) is an unconverted legacy brain, so it never lands in memda's data dir: it is ARCHIVED,
  // with its -wal/-shm beside it, under <target>/legacy-archive/<its path in the legacy home>. That holds
  // wherever it lives -- a top-level data/ entry is re-planned, a nested one (live-data/) is excluded
  // from its parent's copy and planned on its own -- so it is in the files manifest as `archive`.
  for (const file of (brain.carried || [])) {
    const resolved = path.resolve(file);
    for (const member of [resolved, ...S.databaseSidecars(resolved)]) {
      const isMain = member === resolved;
      // LSTAT, never existsSync/stat: the probe is "is there anything under this name", and a `-wal`
      // that is a symlink must not be resolved (the rehearsal's copy carries links as links). What is
      // there is excluded from its parent's copy and carried by its own entry, and copyEntry types it
      // itself -- a link as a link.
      if (!isMain && !pisInside.lstatExists(member)) continue;
      excludes.add(member); // never also byte-copied by its parent dir's walk
      const dst = archiveDst(dstRoot, rel(member), maps);
      const entry = entries.get(member);
      if (entry) {
        entry.action = 'archive';
        entry.dst = dst;
        entry.carried = true;
      } else {
        extraEntries.push({ area: 'brain', name: path.basename(member), src: member, dst, action: 'archive', carried: true });
      }
      if (isMain) carried.push({ src: resolved, name: path.basename(resolved), dst });
    }
  }
  return { excludes, carried, extraEntries };
}
function readdirForPlan(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (error && S.UNREADABLE_DIR_CODES.has(error.code)) return null; // HANDLE: see above
    throw error; // RETHROW: any other readdir failure is a real problem
  }
}

// `readdirForPlan`, but with the entry TYPES: a walk that only cares about directories can tell one
// from a file without an lstat per entry, which matters because a `**` walk crosses a multi-million-file
// tree.
function readdirForPlanTypes(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error && S.UNREADABLE_DIR_CODES.has(error.code)) return null; // HANDLE: see readdirForPlan
    throw error; // RETHROW: any other readdir failure is a real problem
  }
}

// Is this dirent a real directory (never a link)? A type the platform did not report falls back to an
// lstat, which also never follows a link.
function direntIsDirectory(dirent, abs) {
  if (dirent.isDirectory()) return true;
  if (dirent.isFile() || dirent.isSymbolicLink() || dirent.isFIFO() || dirent.isSocket()
      || dirent.isCharacterDevice() || dirent.isBlockDevice()) return false;
  try {
    return fs.lstatSync(abs).isDirectory();
  } catch {
    return false; // expected: an entry that vanished between readdir and here is not a directory
  }
}

// Every regular file under `dir` (never following a symlink), as a path RELATIVE to it, matched
// against `glob` (which may itself contain a `/`). Sorted, so two runs plan the same entries.
// Append every item of `items` to `target` in place. Spreading `items` into push() passes each item as a
// call argument, and V8 throws RangeError "Maximum call stack size exceeded" once that runs past about
// 100k items -- a large home's sessions plan does -- so the plan appends with a loop.
function appendAll(target, items) {
  for (const item of items) target.push(item);
  return target;
}

function walkGlobFiles(dir, glob, rel = '', depth = 0, out = []) {
  if (depth > NESTED_GLOB_MAX_DEPTH) return out;
  const names = readdirForPlan(dir);
  if (names === null) return out;
  for (const name of names.sort()) {
    const child = path.join(dir, name);
    const relPath = rel ? `${rel}/${name}` : name;
    let stat;
    try {
      stat = fs.lstatSync(child);
    } catch {
      continue; // HANDLE: an entry that vanished between readdir and lstat is simply not planned
    }
    if (stat.isDirectory()) {
      walkGlobFiles(child, glob, relPath, depth + 1, out);
      continue;
    }
    if (!stat.isFile()) continue; // a socket or link whose name matches is not a file to transform
    if (globMatch(glob, relPath)) out.push(relPath);
  }
  return out;
}

// Every DIRECTORY under `dir` (never following a symlink), as a path RELATIVE to it, whose relative
// path matches `glob` (which may itself contain `/` and `**`). Sorted, so two runs plan the same
// entries. A match can sit at any depth, so the walk descends through non-matching directories and
// returns directories only: a matching FILE name is not a subtree to skip. A matched directory is never
// descended into: it is excluded from its parent's copy, so nothing under it is planned or carried and
// stopping here keeps the walk off the very subtrees this rule exists to skip.
function walkGlobDirs(dir, glob, rel = '', depth = 0, out = []) {
  if (depth > NESTED_GLOB_MAX_DEPTH) return out;
  const dirents = readdirForPlanTypes(dir);
  if (dirents === null) return out;
  for (const dirent of [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const name = dirent.name;
    const child = path.join(dir, name);
    // Only a real directory is a subtree: the dirent type answers this for the files (the vast
    // majority) with no lstat at all, and a link is never a directory here, so it is never descended.
    if (!direntIsDirectory(dirent, child)) continue;
    const relPath = rel ? `${rel}/${name}` : name;
    if (globMatch(glob, relPath)) { out.push(relPath); continue; }
    walkGlobDirs(child, glob, relPath, depth + 1, out);
  }
  return out;
}

function nestedPlan({ classes, srcRoot, dstRoot, maps }) {
  const entries = [];
  const excludes = new Set();
  const nested = (classes && classes.nested) || {};
  for (const rel of Object.keys(nested).sort()) {
    const action = nested[rel];
    actionKind(action); // validate the declared action early
    const segments = String(rel).split('/');
    const name = segments[segments.length - 1];
    const dirSegments = segments.slice(0, -1);
    const kind = actionKind(action);
    // The glob form: a `*` in the LAST segment names a family of files inside a directory the manifest
    // copies whole (`sessions/*.jsonl`). Each matching regular file becomes its OWN entry -- excluded
    // from its parent's copy, so it is transformed exactly once and verify-files can re-derive it --
    // while every other file of that directory rides the parent's copy untouched.
    const wildIndex = dirSegments.findIndex((segment) => String(segment).includes('*'));
    if (wildIndex >= 0) {
      // A wildcard DIRECTORY segment: descend from the deepest literal prefix and match each path
      // relative to that prefix against the wildcard tail (`data/sessions/*/*.jsonl`,
      // `data/program-lanes/**/.venv`).
      const prefixSegments = dirSegments.slice(0, wildIndex);
      const tailGlob = [...dirSegments.slice(wildIndex), name].join('/');
      const prefixDir = path.join(srcRoot, ...prefixSegments);
      // LSTAT first, for the same reason as the single-directory form below: a link is never walked
      // through (its target is another tree, or gone).
      let prefixStat;
      try {
        prefixStat = fs.lstatSync(prefixDir);
      } catch {
        continue; // HANDLE: a legacy install need not hold the directory
      }
      if (!prefixStat.isDirectory()) continue;
      // The tail names FILES (`data/sessions/*/*.jsonl`): one entry per matching regular file.
      // The literal prefix moves with the brand (it is a manifest-named path); a segment the glob
      // MATCHED is carried verbatim -- it is a directory the writer named (the Memda session-file
      // store's project slug is the session's own cwd, never a brand token).
      const matched = name.includes('*')
        ? walkGlobFiles(prefixDir, tailGlob)
        // The tail names DIRECTORIES (`data/program-lanes/**/.venv`, `.../items/*/repo_base`): each
        // matching directory becomes its OWN entry and is excluded from its parent's copy, so the walk
        // never descends into it (files.js copyDir honours plan.excludes) and nothing under it is
        // planned or carried.
        : walkGlobDirs(prefixDir, tailGlob);
      for (const relUnderPrefix of matched) {
        const relPath = [...prefixSegments, relUnderPrefix].join('/');
        const file = path.join(prefixDir, ...relUnderPrefix.split('/'));
        excludes.add(path.resolve(file));
        entries.push({
          area: prefixSegments.length ? prefixSegments[0] : 'home',
          name: relPath,
          src: file,
          dst: kind === 'archive'
            ? archiveDst(dstRoot, relPath, maps)
            : path.join(dstRoot, ...prefixSegments.map((segment) => maps.mapName(segment)), ...relUnderPrefix.split('/')),
          action,
          nested: relPath,
        });
      }
      continue;
    }
    if (name.includes('*')) {
      const dir = path.join(srcRoot, ...dirSegments);
      // LSTAT first: a path that is a symlink is never walked through. The rehearsal's copy carries its
      // links as links, and a link's target is outside the tree being migrated (or gone), so readdir
      // would either read another tree (`chmod 0o000` -> EACCES, which is not the ENOENT below and
      // would escape as a crash) or fail outright. A link (or any non-directory) holds no entries to
      // transform, so the skip is the same one an absent directory gets.
      let dirStat;
      try {
        dirStat = fs.lstatSync(dir);
      } catch {
        continue; // HANDLE: a legacy install need not hold the directory
      }
      if (!dirStat.isDirectory()) continue;
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch (error) {
        if (error && S.UNREADABLE_DIR_CODES.has(error.code)) continue; // HANDLE: absent, or unreadable -> refused by plan-stage
        throw error; // RETHROW: any other readdir failure must not be read as "nothing to transform"
      }
      for (const match of names.filter((candidate) => globMatch(name, candidate)).sort()) {
        const file = path.join(dir, match);
        let stat;
        try {
          stat = fs.lstatSync(file);
        } catch {
          continue; // HANDLE: an entry that vanished between readdir and lstat is simply not planned
        }
        if (!stat.isFile()) continue; // a directory or socket whose name matches the glob is not a file to transform
        const relPath = [...dirSegments, match].join('/');
        excludes.add(path.resolve(file));
        entries.push({
          area: dirSegments.length ? dirSegments[0] : 'home',
          name: relPath,
          src: file,
          dst: kind === 'archive'
            ? archiveDst(dstRoot, relPath, maps)
            // An agent-session file under a `sessions` dir keeps its own name (sessions-consolidate.js
            // `isAgentSessionName`: the DB cells and its siblings name it verbatim).
            : path.join(dstRoot, ...dirSegments.map((segment) => maps.mapName(segment)), dirSegments[dirSegments.length - 1] === 'sessions' && isAgentSessionName(match, S.LEGACY) ? match : maps.mapName(match)),
          action,
          nested: relPath,
        });
      }
      continue;
    }
    const src = path.join(srcRoot, ...segments);
    try {
      fs.lstatSync(src);
    } catch {
      continue; // expected: a legacy install need not hold every nested path the manifest names
    }
    excludes.add(path.resolve(src));
    entries.push({
      area: segments.length > 1 ? segments[0] : 'home',
      name: rel,
      src,
      dst: kind === 'archive' ? archiveDst(dstRoot, rel, maps) : path.join(dstRoot, ...segments.map((segment) => maps.mapName(segment))),
      action,
      nested: rel,
    });
  }
  return { entries, excludes };
}

// Read-only: readdir/lstat the source home and data dirs and classify each entry. `data` is descended
// into as the data area root rather than classified as a home entry. `dataDir` is the layout's own
// resolved data dir (layout-source.js), which a legacy service unit may have pinned OUTSIDE
// `<home>/data`: see pinnedDataDirPlan. `brainDir` is the layout's own brain dir (the same pin read
// through MEMDA_DATA_DIR), and `adoptSeam` is a TEST-ONLY seam for the adoption guard (see
// pinned-dir-adopt.js `planPinnedDirAdoption`).
function planFiles({ fromHome, toHome, classes, maps, brand = { legacy: S.LEGACY, current: S.CURRENT }, brain = null, sessionsStagingDir = null, dataDir = null, brainDir = null, adoptSeam = null }) {
  // The instant this census begins: the carried-path guard reads it (returned below) to tell a source
  // born mid-pass from one the walk could have seen. Read before any walk, so no entry predates it.
  const censusAt = Date.now();
  if (!fromHome || !toHome) throw new Error('planFiles: fromHome and toHome are required');
  if (!classes) throw new Error('planFiles: classes is required');
  if (!maps || typeof maps.mapName !== 'function') throw new Error('planFiles: maps.mapName is required');

  // The source root is `<fromHome>/<the INJECTED brand's legacy home dir name>`. It used to be a
  // hardcoded LEGACY.homeDirName, which is right only for the identity pair (tools) -- a non-identity
  // pair (the exported product's) reads the source under the wrong home dir and its copyfile of the
  // brain and every classified file hits ENOENT. index.js's apply threads the same `brand` it handed
  // createMaps; the default keeps the identity pair byte-identical.
  const srcRoot = path.join(fromHome, brand.legacy.homeDirName);
  // The target root is `<toHome>/<brand.current.homeDirName>`. It is resolved through the caller's BRAND
  // path map (never mapPath, which also carries the run's `--path-alias` pairs: a user alias must not
  // be able to move the root the run writes under, which index.js fixes at `<toHome>/<current home>`
  // for the engine and the verify step alike). This way the root carries the SAME brand pair as every
  // other name and path the run writes (the export pair in an export run, the identity pair in
  // tools); the injected brand's own current.homeDirName is the fallback when no map is supplied.
  const brandPath = typeof maps.mapBrandPath === 'function' ? maps.mapBrandPath : maps.mapPath;
  const dstRoot = typeof brandPath === 'function' ? brandPath(srcRoot) : path.join(toHome, brand.current.homeDirName);
  const entries = [];
  const unclassified = [];

  const areas = [
    { area: 'home', dir: srcRoot, rel: '' },
    { area: 'data', dir: path.join(srcRoot, DATA_DIR_NAME), rel: DATA_DIR_NAME },
  ];

  for (const { area, dir, rel } of areas) {
    for (const name of readdirIfExists(dir).sort()) {
      // The data dir itself is the data area root; the loop above descends into it.
      if (area === 'home' && name === DATA_DIR_NAME) continue;
      const action = resolveAction(classes, area, name, maps);
      if (action === null) {
        unclassified.push({ area, name });
        continue;
      }
      actionKind(action); // validate the declared action early
      const relFromSource = rel ? `${rel}/${name}` : name;
      entries.push({
        area,
        name,
        src: path.join(dir, name),
        // An archived set is never written where the new install's own restore paths read; it
        // lands under <target>/legacy-archive/<its path relative to the legacy home>.
        dst: actionKind(action) === 'archive'
          ? archiveDst(dstRoot, relFromSource, maps)
          : path.join(dstRoot, rel, maps.mapName(name)),
        action,
      });
    }
  }

  // A transform entry is the one kind read whole into memory (the transformer takes a string), so its
  // size is bounded here, at plan time: an oversize one is a refusal naming the file, never a RangeError
  // (or a V8 string-length crash) halfway through an apply. Every other byte is streamed or paged.
  const oversize = [];
  for (const entry of entries) {
    if (actionKind(entry.action) !== 'transform') continue;
    const bytes = transformSourceSizeOrVanished(entry.src);
    if (bytes === null) continue; // the transform source vanished since the walk: the copy skips and counts it
    if (bytes > S.MAX_TRANSFORM_BYTES) oversize.push({ area: entry.area, name: entry.name, bytes });
  }
  for (const entry of entries) {
    if (entry.action && entry.action.transform === 'dotenv' && !oversize.some((o) => o.name === entry.name && o.area === entry.area)) {
      entry.meta = dotenvMetaOrVanished(entry, maps);
    }
  }

  // The engine-migrated brain set is excluded from the byte copy, and the brain itself is
  // planned as an explicit entry when it does not live at the top level of <home> or <home>/data.
  const bySrc = new Map(entries.map((entry) => [path.resolve(entry.src), entry]));
  const brainInfo = brainPlan({ brain, dstRoot, srcRoot, maps, entries: bySrc });
  appendAll(entries, brainInfo.extraEntries);
  // The nested archive sets ride the same exclusion idea, one level down.
  const nestedInfo = nestedPlan({ classes, srcRoot, dstRoot, maps });
  appendAll(entries, nestedInfo.entries);
  // A legacy unit that pinned its data dir outside `<home>/data` (the split layout)
  // has its databases planned here as their own `db` entries -- the census reads them, so the run must
  // migrate them, never byte-snapshot them -- and a name that is a non-empty database on both sides is
  // a refusal (see pinnedDataDirPlan). Runs after the brain and the nested sets, so an entry those
  // rules already made is never planned twice.
  // EVERY pinned dir -- `dataDir` AND `brainDir` -- not just the CTM one: when no env
  // variable names the Memda pin (layout-source.js `spawnRuleDataDir` reads it off the home's files),
  // `brainDir` is the pinned dir, and a top-level database under it must be MIGRATED (its path cells
  // rewritten), never byte-copied to a directory the new build does not read.
  const pinnedInfo = S.pinnedDataDirPlan({ dataDir, brainDir, srcRoot, dstRoot, classes, maps, entries });
  appendAll(entries, pinnedInfo.extraEntries);
  // ONE SESSIONS DIRECTORY (sessions-consolidate.js): the transcripts carried under
  // `<home>/live-data/sessions` and `<home>/data/sessions` are MOVED to
  // `<target home>/sessions/<their relative path>` (the only sessions directory the target's own
  // resolvers compute with no pin), the entries above that named them are re-routed there, and
  // `<home>/sessions/**` keeps its place except for the depths the manifest's single-directory glob
  // never claimed, which this step claims so their records are re-tagged too. A destination two source
  // files would share is CLASSIFIED (identical: one kept; line-prefix: the shorter archived; divergent:
  // a plan refusal whose list goes to `sessionsStagingDir`); `sessions` in the summary carries the three
  // counts and the refusal, and the run summary prints them.
  const sessionsInfo = S.planSessionsConsolidation({ srcRoot, dstRoot, maps, entries, maxTransformBytes: S.MAX_TRANSFORM_BYTES, stagingDir: sessionsStagingDir });
  appendAll(entries, sessionsInfo.entries);
  appendAll(oversize, sessionsInfo.oversize);
  // THE CODEX HOME (codex-home.js, design rule) -- three rules, all applied to the FINAL entry list so
  // no class can loosen them:
  //   * a codex home the run carries SOMETHING out of is planned CHILD BY CHILD, never as one directory:
  //     keeping the directory entry would make the carried-path guard count every stored rollout path
  //     under it `skipped_in_plan`, while the manifest's nested entries DO carry those transcripts and
  //     must be seen as carrying them. A codex home nothing under which is carried keeps its own class
  //     entry, and is then covered by it exactly as the manifest says;
  //   * a credential file directly inside a codex home is NEVER carried, whatever the manifest says about
  //     it (`isCodexSecretPath`): an entry that would carry one is dropped here, so a broader `copy` on
  //     the whole directory -- or on `live-data`, which is `copy` already -- cannot override the rule;
  //   * default-deny for everything else the plan does not name: each direct child of a codex home that
  //     no entry covers is excluded from any directory walk AND planned as its own `skip` entry, so a
  //     stored `path` cell naming it is counted `skipped_in_plan` rather than refused. CTM's own managed
  //     skill copies are such children, which is how the owner-authored skill directories are the only
  //     ones carried.
  const carries = (entry) => {
    const kind = actionKind(entry.action);
    return kind !== 'skip' && kind !== 'rebuild';
  };
  const codexHomes = S.codexHomeDirs({ srcRoot, fs }).map((dir) => path.resolve(dir));
  const perChild = codexHomes.length > 0 && entries.some((entry) => carries(entry) && codexHomes.some((home) => pisInside.isInside(home, path.resolve(entry.src))));
  const planEntries = entries.filter((entry) => {
    const resolved = path.resolve(entry.src);
    if (perChild && codexHomes.includes(resolved)) return false;
    if (S.isCodexSecretPath(resolved)) return !carries(entry);
    return true;
  });
  const codex = S.codexPlan({ srcRoot, dstRoot, maps, planned: new Set(planEntries.map((entry) => path.resolve(entry.src))), homes: codexHomes, perChild, fs });
  appendAll(planEntries, codex.entries);
  // ADOPT A PINNED DATA DIR (pinned-dir-adopt.js). A legacy unit that pinned its data dir
  // outside `<home>/data` (`MEMDA_DATA_DIR` and/or `CTM_DATA_DIR` naming `<home>/live-data`) left
  // every family it holds at `<target>/live-data/`, where nothing in the new build looks. Everything
  // the three earlier mechanisms did not already claim is CARRIED to `<target>/data/<its relative
  // path>`; a name whose manifest skip reason is process liveness (a pid, lock, socket or the
  // live-data shield marker) is ARCHIVED under `<target>/legacy-archive/live-data/`, never dropped; a
  // `<home>/data` twin of the same destination is classified (identical / line-prefix / divergent).
  // Nothing refuses over a divergent pair, and a file the plan forgot refuses with a COUNT only.
  const adoptInfo = S.planPinnedDirAdoption({
    pinnedDirs: [dataDir, brainDir],
    srcRoot,
    dstRoot,
    classes,
    maps,
    entries: planEntries,
    claimed: new Set([...brainInfo.excludes, ...nestedInfo.excludes, ...pinnedInfo.excludes, ...sessionsInfo.excludes, ...codex.excludes]),
    stagingDir: sessionsStagingDir,
    seam: adoptSeam,
    protectedDirs: codexHomes,
    // The divergent DATABASE pairs `pinnedDataDirPlan` planned above (the walk skips them, so
    // they would be missing from the operator's list otherwise).
    extraDiverted: pinnedInfo.diverted,
    fs,
  });
  appendAll(planEntries, adoptInfo.entries);
  const mergedFamilies = familiesToObject(pinnedInfo.families, adoptInfo.families);
  return {
    srcRoot,
    dstRoot,
    // When this census began (ms); the carried-path guard excuses only a source born after it.
    censusAt,
    entries: planEntries,
    unclassified,
    sessions: sessionsInfo.summary,
    // The classified clash groups as the ENGINE's own lookup (`old path -> group`),
    // plus the mutable counts it fills. index.js hands this to the transform-dbs step and reads the
    // counts back for the `sessions index rows:` line; a run whose transcripts never clash carries an
    // empty map and the line prints zeros.
    // The clash index keys each old path `~/<legacy home dir>/...`, so it needs the INJECTED
    // brand's legacy home dir name, not brand.js's identity default (a non-identity pair would key the
    // carried transcripts under the wrong prefix and the fold would miss them).
    sessionsClash: S.sessionsClashIndex(sessionsInfo.groups, { srcRoot, legacy: brand.legacy }),
    pinnedDataDir: { entries: pinnedInfo.extraEntries.length, refusals: pinnedInfo.refusals },
    // What the pinned-dir adoption carried (and archived), per family, plus its own guard's
    // refusals and the two operator-facing lists. Counts only in the summary (index-format.js prints
    // them from here), so `--json` carries them too.
    pinnedDirAdopt: {
      families: mergedFamilies,
      totals: sumCounters(mergedFamilies),
      liveness: adoptInfo.livenessNames,
      diverted: adoptInfo.divertedPaths.length,
      listPath: adoptInfo.listPath,
      // The guard's own counts -- a file born while the plan ran (`arrivedDuringPlan`) is
      // carried by the next incremental pass, a sidecar of an already-decided database
      // (`sidecarsDuringPlan`) is folded into its snapshot, and a real hole (`unaccounted`) refuses the
      // run. The 0600 list of every kind is named by its path, counts only in the summary.
      arrivedDuringPlan: adoptInfo.arrivedDuringPlan || 0,
      sidecarsDuringPlan: adoptInfo.sidecarsDuringPlan || 0,
      unaccounted: adoptInfo.unaccounted || 0,
      unaccountedListPath: adoptInfo.unaccountedListPath || null,
      refusals: adoptInfo.refusals,
      // The paths the plan actually carried to `<target>/data/<rel>`, merged from the
      // two halves (the top-level databases and the walk). The run's path map and the verifier's own
      // copy of it are built from EXACTLY this list, so a cell is rewritten to `<target>/data/...` only
      // for a file that is really there.
      paths: S.mergePinnedPaths(pinnedInfo.paths, adoptInfo.paths),
    },
    oversize,
    ok: unclassified.length === 0 && oversize.length === 0 && sessionsInfo.refusals.length === 0 && pinnedInfo.refusals.length === 0 && adoptInfo.refusals.length === 0,
    excludes: new Set([...brainInfo.excludes, ...nestedInfo.excludes, ...pinnedInfo.excludes, ...sessionsInfo.excludes, ...codex.excludes, ...adoptInfo.excludes]),
    brainCarried: brainInfo.carried,
  };
}

// The per-family counters of the two halves of the pinned-dir plan (`pinnedDataDirPlan` counts the
// top-level databases, `planPinnedDirAdoption` everything else), merged into one plain object for the
// result (`--json`-friendly) and summed field by field.
function familiesToObject(...maps) {
  const out = {};
  for (const map of maps) {
    for (const [name, counters] of map || []) {
      const into = out[name] || { carried: 0, identical: 0, prefix: 0, divergent: 0, replaced: 0, archived: 0, sidecars: 0 };
      for (const field of Object.keys(into)) into[field] += counters[field] || 0;
      out[name] = into;
    }
  }
  return out;
}

// The summary line's totals: the per-family counters added up.
function sumCounters(families) {
  const totals = { carried: 0, identical: 0, prefix: 0, divergent: 0, replaced: 0, archived: 0, sidecars: 0 };
  for (const counters of Object.values(families || {})) {
    for (const field of Object.keys(totals)) totals[field] += counters[field] || 0;
  }
  return totals;
}
exports.archiveDst = archiveDst;
exports.actionKind = actionKind;
exports.escapeRegExp = escapeRegExp;
exports.globToRegExp = globToRegExp;
exports.globMatch = globMatch;
exports.readdirIfExists = readdirIfExists;
exports.resolveAction = resolveAction;
exports.brainPlan = brainPlan;
exports.readdirForPlan = readdirForPlan;
exports.appendAll = appendAll;
exports.walkGlobFiles = walkGlobFiles;
exports.walkGlobDirs = walkGlobDirs;
exports.nestedPlan = nestedPlan;
exports.planFiles = planFiles;
exports.familiesToObject = familiesToObject;
exports.sumCounters = sumCounters;

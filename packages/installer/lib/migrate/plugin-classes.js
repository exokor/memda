'use strict';

// The plugin-DECLARED half of
// the migrator's home classification.
//
// Core classifies the plugin host's own state by generic name (file-classes.json `home`: `secrets`,
// `plugins`, `config.json`), so the host's layout is covered without core naming any plugin. A
// plugin's OWN extra home files are the plugin's business, so the plugin declares them in its
// package.json (`memda.migrate`):
//
//   "memda": { "migrate": { "home": { "<name>": { "action": "copy" | "skip", "reason"?: string } } } }
//
// `home` is the only key and `copy` / `skip` the only actions that carry no payload: `rename` and
// `transform` stay core semantics (a brand rename, a JSON rewrite) a plugin may not ask for. The one
// exception is a plugin whose home entry IS a database: it declares
// `{ "action": "db", "classes": "<column manifest inside its own package>" }`, and that database then
// goes through the engine (brand/path rewriting, verify) with the plugin's own column manifest. The
// declarations are read from the SOURCE install, so an owner who migrates BEFORE upgrading the plugin
// still has the legacy file carried over (the case the decision table turns on).
//
// Hard rules this module obeys (files.js:11-17, index.js:56-58: the migrator requires only node:
// builtins, ../brand.js and its siblings): it requires `node:fs` and `node:path` and nothing else,
// and it never requires the host or a plugin's code — a declaration is read as DATA out of
// package.json files. It reads under the source home only, writes nothing, and never throws on a
// missing file: an install with no plugin manifest at all, or a manifest row whose package is gone,
// simply declares nothing, and the merge (`mergePluginRows` below, what index.js calls) then refuses
// the entry as unclassified — the fail-closed answer.
//
// This reader and packages/shared/plugin-host/manifest-check.js's `validateMigrateSchema` are the SAME rule
// (the migrator may not require the host module, so the rule is stated twice); it is pinned by
// packages/installer/tests/migrate-plugin-classes.test.js, which feeds one fixture table to both.
//
// The uninstalled-plugin case: a home whose plugin manifest does not carry a plugin
// (never installed, or installed without a manifest row) has no declaration for that plugin's own
// home files — the plugin moved them out of core, so core may not name them back and
// the run would otherwise refuse every one of them. The smallest correct rule is the one its own
// decision table turns on: read the plugin's declaration as DATA out of the LEGACY SOURCE TREE's own
// checkout (`<legacySource>/plugins/<dir>/package.json`, the layout the tools repo ships), so an
// owner who migrates before upgrading the plugin still has the file carried.
//
// Extension (the hand-placed-file case): a plugin the operator uses WITHOUT ever installing
// it — a hand-placed home file the plugin itself still reads (its declaration is the only thing that
// names the file, because core may not) — and a run with no `--legacy-source` at all leaves nothing
// declaring that file, so the census refuses it. The migrator therefore also reads the declarations
// shipped in ITS OWN checkout's `plugins/<dir>/package.json` (resolved from `__dirname`, three levels
// up — `<checkout>/installer/lib/migrate`). A pack that does not carry `plugins/` (the thin installer
// ships only `bin/`, `lib/` and `README.md`) resolves to an absent directory and declares nothing —
// the same fail-closed answer as a home with no manifest.
//
// PRECEDENCE: the home's installed-plugins manifest and an explicit `--legacy-source` checkout always
// win over the migrator's own tree (`manifest` ~ `--legacy-source` > own checkout), so a NEWER
// declaration shipped in the migrator's checkout can never reclassify a file a higher-precedence
// source already classes. A lower-precedence declaration that a higher one already covers is
// dropped silently (its class is the higher source's); two declarations at the SAME precedence that
// disagree are still a `migrate_conflict` refusal (fail closed, never a silent pick). Each reason row
// records the `source` it came from (`manifest` / `legacy` / `own`).

const fs = require('node:fs');
const path = require('node:path');

/** The install engine's own name for the plugin manifest (packages/shared/plugin-install/index.js:47). */
const { LEGACY, CURRENT } = require('../brand');

// The installed-plugins manifest and the package.json key a plugin declares itself under, by the name
// a LEGACY home spells them and (when this build is renamed) by the current name too. A legacy home and
// checkout always use the legacy spelling, so a renamed migrator that only knew its own would find no
// plugin and no declaration (a vendor developer-key file would be left unclassified).
const MANIFEST_NAME = LEGACY.pluginsManifestName;
const MANIFEST_NAMES = [...new Set([LEGACY.pluginsManifestName, CURRENT.pluginsManifestName])];
const pluginBlock = (pkg) => (pkg && (pkg[LEGACY.pluginManifestKey] || pkg[CURRENT.pluginManifestKey])) || null;
const NODE_MODULES = 'node_modules';

/** The actions a plugin may declare. `db` is the one that carries a payload. */
const MIGRATE_ACTIONS = Object.freeze(['copy', 'skip', 'db']);
/** A declaration names one home entry, so one path segment with no separator and no `.`/`..` walk. */
const HOME_KEY_RE = /^[A-Za-z0-9._-]+$/;
/** `data` is the data area's own root (files.js descends into it instead of classifying it). */
const RESERVED_NAMES = Object.freeze(['.', '..', 'data']);
/** The host's own limit (manifest-check.js); mirrored here so the two readers agree. */
const REASON_MAX = 300;

// Extension: the migrator's OWN checkout's plugin packages. The tools repo ships one
// directory per plugin under `plugins/` at the checkout root, and this module lives at
// `<checkout>/installer/lib/migrate`, so the root is three levels up. Nothing here is required and
// nothing is executed: a `package.json` is read as data, exactly like the manifest rows.
const OWN_CHECKOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

// A declaration's precedence, lowest number wins: the home's installed-plugins manifest and an
// explicit `--legacy-source` checkout share the top tier (a disagreement between two such sources is
// still a fail-closed refusal), and the migrator's own checkout is the bottom, never-overriding tier.
const SOURCE_PRECEDENCE = Object.freeze({ manifest: 0, legacy: 0, own: 1 });

/** The default own-checkout root (three levels up from this module); its `plugins/` may be absent. */
function defaultOwnCheckout() {
  return OWN_CHECKOUT_ROOT;
}

/** Parse one JSON file, or null. Nothing here is product state, so an unusable file declares nothing. */
function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null; // HANDLE: absent, unreadable or not JSON -> no declaration, never a throw
  }
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false; // HANDLE: a path that cannot be stat'ed holds no package
  }
}

// The plugin manifest sits beside the host config, and the installer can leave two layouts behind
// (packages/installer/lib/plugins.js:64-67): the host-config dir itself (MEMDA_PLUGINS_CONFIG unset:
// `<home>/.memda`) and the installer-wired `<home>/.memda/plugins`. Both are read; a missing one
// contributes no rows.
function manifestDirs(srcHome) {
  return [srcHome, path.join(srcHome, 'plugins')];
}

// A manifest row's `spec` names where the plugin came from: a registry package name (installed under
// `<dir>/node_modules/<name>`) or a local path, which is an IN-TREE plugin dir the row points at
// directly. Both are only ever READ, and neither has to exist.
function localDirForSpec(spec, dir) {
  if (typeof spec !== 'string') return null;
  let value = spec.trim();
  if (!value) return null;
  if (value.startsWith('file:')) value = value.slice('file:'.length).replace(/^\/\//, '');
  if (value.startsWith('./') || value.startsWith('../')) return path.resolve(dir, value);
  if (path.isAbsolute(value)) return value;
  return null; // HANDLE: a registry spec names no directory this run can read
}

// Every directory a manifest row could hold a package.json in, in a stable order.
function packageDirsForRow(dir, row) {
  const dirs = [];
  const name = row && typeof row.name === 'string' ? row.name : null;
  if (name) dirs.push(path.join(dir, NODE_MODULES, name));
  const local = localDirForSpec(row && row.spec, dir);
  if (local) dirs.push(local);
  return dirs;
}

// A declaration is attributable to a plugin, and keys plugin data by the stable `memda.id`;
// the package name (then the manifest row) is the fallback for a package that declares nothing.
function pluginIdFor(pkg, row) {
  const block = pluginBlock(pkg);
  const id = block ? block.id : undefined;
  if (typeof id === 'string' && id) return id;
  if (typeof pkg.name === 'string' && pkg.name) return pkg.name;
  if (row && typeof row.name === 'string' && row.name) return row.name;
  return '(unnamed plugin)';
}

/** The reason for a declaration, or a generated one. Never a value, never a path. */
function reasonForAction(action, plugin) {
  return `${action}: declared by plugin ${plugin} in package.json memda.migrate.home`;
}

/** Why one `memda.migrate.home` entry is not a declaration this migrator accepts, or null. */
function entryProblem(name, entry) {
  if (!HOME_KEY_RE.test(name) || RESERVED_NAMES.includes(name)) return 'name';
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'value';
  for (const key of Object.keys(entry)) {
    // `classes` is the column manifest a `db` entry migrates through, and it
    // is the ONLY action that carries one -- copy/skip have no columns to class.
    if (key !== 'action' && key !== 'reason' && key !== 'classes') return 'key';
  }
  if (!MIGRATE_ACTIONS.includes(entry.action)) return 'action';
  if (entry.reason !== undefined && (typeof entry.reason !== 'string' || entry.reason.length > REASON_MAX)) return 'reason';
  if (entry.action === 'db' && (typeof entry.classes !== 'string' || !entry.classes)) return 'classes';
  if (entry.action !== 'db' && entry.classes !== undefined) return 'classes';
  return null;
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// The column manifest a `db` declaration names, read from inside the plugin's own package. Anything
// that is not a manifest this migrator can plan with is a refusal, never a silent byte copy: the
// engine would refuse the database column by column later, with the plugin's mistake pointing nowhere.
function readColumnManifest(pkgDir, spec, plugin) {
  const file = path.resolve(pkgDir, spec);
  if (!inside(pkgDir, file)) return { error: `plugin ${plugin} declares a db manifest outside its package: ${spec}` };
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    // REPORT: a declaration the migrator cannot read is named (with the code, never the file's
    // content), and the entry is dropped -- fail closed, never a silent byte copy of a database
    // whose columns nothing classes.
    return { error: `plugin ${plugin} declares a db manifest that is not readable JSON (${spec}): ${error.code || error.message}` };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || typeof manifest.dbs !== 'object' || manifest.dbs === null) {
    return { error: `plugin ${plugin} declares a db manifest without a "dbs" object (${spec})` };
  }
  return { manifest };
}

/**
 * Collect the home entries the SOURCE install's plugins declare.
 *
 * @param {{ srcHome?: string, legacySource?: string, ownCheckout?: string|null }} opts `srcHome` is
 *   the migrator's source home dir (`<fromHome>/.memda`); `legacySource` is the legacy install's own
 *   checkout (`--legacy-source`), whose `plugins/<dir>/package.json` declarations are read too
 * for the uninstalled-plugin case; `ownCheckout` is the migrator's OWN checkout root
 *   (default: three levels up from this module), whose `plugins/<dir>/package.json` is read as the
 *   lowest-precedence source — pass `null` to read no own checkout at all
 * @returns {{ home: Record<string, string>, dbs: Record<string, object>, reasons: Record<string, { why: string, plugin: string, source: string }>,
 *            refusals: string[] }}
 *
 * Reads `<srcHome>/memda-plugins.json` and `<srcHome>/plugins/memda-plugins.json` (whichever exist),
 * each row's installed `package.json` under that same dir's `node_modules/<name>/`, the in-tree
 * dir a local row spec names, every `<legacySource>/plugins/*` package that declares a `memda.migrate`
 * block (when `legacySource` is given), and every `<ownCheckout>/plugins/*` package (extension,
 * the hand-placed-file case). Precedence: the manifest and `--legacy-source` (top tier) over the
 * migrator's own checkout (bottom tier); a lower source never reclasses a name a higher one declares.
 * Invalid or unknown declarations become refusals, and a name two plugins at the SAME tier disagree
 * about is a refusal too (never a silent pick). Never throws.
 *
 * `dbs` is the subset of declarations whose action is `db`: the parsed column
 * manifest each one names, which the engine migrates that database through.
 */
function collectPluginClasses({ srcHome, legacySource, ownCheckout } = {}) {
  const home = {};
  const dbs = {};
  const reasons = {};
  const refusals = [];
  const hasHome = typeof srcHome === 'string' && !!srcHome;
  const hasLegacy = typeof legacySource === 'string' && !!legacySource;
  if (!hasHome && !hasLegacy) return { home, dbs, reasons, refusals };

  // Extension: the own checkout is read alongside a real source, never on its own (a bare
  // `collectPluginClasses()` classifies nothing). `null` disables it (a caller pinning one source).
  const ownRoot = ownCheckout === undefined ? defaultOwnCheckout() : ownCheckout;

  const declared = new Map(); // name -> { action, plugin, rank }, the winning declaration so far
  const seenDirs = new Set(); // the package dirs already visited, so no package is read twice

  // Reading one plugin package's `memda.migrate` block into the shared map. Addressable-by-name only:
  // never requires the package, only reads its package.json as data. `source` is the precedence tier
  // the package was found in (`manifest` / `legacy` / `own`).
  const considerPackage = (pkg, row, pkgDir, source) => {
    const rank = SOURCE_PRECEDENCE[source];
    const block = pluginBlock(pkg);
    const migrate = block ? block.migrate : undefined;
    if (migrate === undefined || migrate === null) return; // no declaration: nothing to say
    const plugin = pluginIdFor(pkg, row);
    if (typeof migrate !== 'object' || Array.isArray(migrate)) {
      refusals.push(`plugin ${plugin} declares an invalid migrate declaration`);
      return;
    }
    for (const keyName of Object.keys(migrate).sort()) {
      if (keyName !== 'home') refusals.push(`plugin ${plugin} declares an invalid migrate declaration: unknown key ${JSON.stringify(keyName)}`);
    }
    const entries = migrate.home;
    if (entries === undefined || entries === null) return;
    if (typeof entries !== 'object' || Array.isArray(entries)) {
      refusals.push(`plugin ${plugin} declares an invalid migrate declaration: "home" must be an object`);
      return;
    }
    for (const name of Object.keys(entries).sort()) {
      const entry = entries[name];
      if (entryProblem(name, entry)) {
        refusals.push(`plugin ${plugin} declares an invalid migrate entry ${name}`);
        continue;
      }
      const action = entry.action;
      const prior = declared.get(name);
      if (prior) {
        if (prior.rank < rank) continue; // a higher-precedence source already classes it: never override
        if (prior.action === action) continue; // the same declaration twice: already declared
        // Fail closed at the SAME tier: the row is dropped as well as reported, so neither plugin's
        // action is a silent pick -- the run refuses and names both.
        refusals.push(`migrate_conflict: plugin ${plugin} declares home entry ${name} ${action}, but plugin ${prior.plugin} declares ${prior.action}`);
        delete home[name];
        delete dbs[name];
        delete reasons[name];
        continue;
      }
      if (action === 'db') {
        // The declaration is only usable with the column manifest it
        // names; a manifest this reader cannot use is a refusal, never a silent byte copy.
        const read = readColumnManifest(pkgDir, entry.classes, plugin);
        if (read.error) {
          refusals.push(read.error);
          continue;
        }
        dbs[name] = read.manifest;
      }
      declared.set(name, { action, plugin, rank });
      home[name] = action;
      reasons[name] = {
        why: typeof entry.reason === 'string' && entry.reason ? entry.reason : reasonForAction(action, plugin),
        plugin,
        source,
      };
    }
  };

  // The tools-repo layout: one directory per plugin under a `plugins/` root, each a package.json read
  // as data. A missing root or a package that declares nothing contributes no rows.
  const considerPluginsTree = (pluginsRoot, source) => {
    let dirs = [];
    try {
      dirs = fs.readdirSync(pluginsRoot).sort();
    } catch {
      dirs = []; // HANDLE: a root without a plugins/ dir declares nothing
    }
    for (const name of dirs) {
      const pkgDir = path.join(pluginsRoot, name);
      const key = path.resolve(pkgDir);
      if (seenDirs.has(key) || !isDirectory(pkgDir)) continue;
      seenDirs.add(key);
      const pkg = readJson(path.join(pkgDir, 'package.json'));
      if (pkg) considerPackage(pkg, null, pkgDir, source);
    }
  };

  if (hasHome) {
    for (const dir of manifestDirs(srcHome)) {
      const rows = [];
      for (const name of MANIFEST_NAMES) {
        const manifest = readJson(path.join(dir, name));
        if (manifest && Array.isArray(manifest.plugins)) rows.push(...manifest.plugins);
      }
      for (const row of rows) {
        for (const pkgDir of packageDirsForRow(dir, row)) {
          const key = path.resolve(pkgDir);
          if (seenDirs.has(key) || !isDirectory(pkgDir)) continue;
          seenDirs.add(key);
          const pkg = readJson(path.join(pkgDir, 'package.json'));
          if (pkg) considerPackage(pkg, row, pkgDir, 'manifest');
        }
      }
    }
  }

  // The legacy checkout's own in-tree plugins (the tools repo ships one directory per
  // plugin under `plugins/`). A missing root or a package that declares nothing contributes no rows.
  if (hasLegacy) considerPluginsTree(path.join(legacySource, 'plugins'), 'legacy');

  // Extension: the migrator's OWN checkout's plugins, the lowest-precedence source. Absent in
  // a pack that ships no `plugins/` (the thin installer), where it declares nothing.
  if (typeof ownRoot === 'string' && ownRoot) considerPluginsTree(path.join(ownRoot, 'plugins'), 'own');

  return { home, dbs, reasons, refusals };
}

/**
 * The merge half: the classes index.js plans with — `readManifests`'s own value
 * (`{ columns, files }`, index.js:147-150's single build site) with the SOURCE install's
 * `memda.migrate.home` declarations merged into `files.home`, plus the declarations' refusals.
 *
 * It runs before anything is planned, so an owner who migrates BEFORE upgrading the plugin still has
 * the legacy file carried over.
 *
 * Core wins unconditionally, in EITHER area: a declared name the manifest already classifies as a home
 * entry keeps its own row, and one it classifies as a DATA entry (`files.data`) is dropped too, so a
 * plugin can never reclassify a core name or reach a data-area class. A name two
 * plugins disagree about is already gone from `collectPluginClasses().home` and arrives as a refusal
 * instead: fail closed, never a silent pick. The input is never mutated.
 *
 * `dbs` carries the `db` declarations' own column manifests: the caller
 * migrates and verifies each of those databases through its manifest instead of the run's, so a
 * plugin's database is classed by the plugin's own contract and never by core's.
 *
 * @param {{ columns: object, files: { home: object, data?: object, [key: string]: unknown } }} manifests
 * @param {string} srcHome the migrator's source home dir (`<fromHome>/.memda`)
 * @param {{ legacySource?: string, ownCheckout?: string|null }} [opts] the legacy checkout whose own
 * plugin declarations are read as a fallback, and the migrator's own checkout root
 *   (default three levels up; `null` = none), whose `plugins/` is the LOWEST-precedence
 *   source: it is read WITHOUT `--legacy-source` (the hand-placed-file case) and can never override
 *   the manifest or an explicit `--legacy-source`
 * @returns {{ columns: object, files: object, dbs: Record<string, object>, refusals: string[] }}
 */
function mergePluginRows(manifests, srcHome, opts = {}) {
  const declared = collectPluginClasses({
    srcHome,
    legacySource: opts.legacySource,
    // `undefined` (no key) keeps the default own checkout; an explicit `null` disables it.
    ownCheckout: opts.ownCheckout,
  });
  const files = { ...manifests.files, home: { ...manifests.files.home } };
  const dbs = {};
  for (const [name, action] of Object.entries(declared.home)) {
    if (Object.prototype.hasOwnProperty.call(files.home, name)) continue; // the core home row wins
    if (Object.prototype.hasOwnProperty.call(manifests.files.data || {}, name)) continue; // the core data row wins
    files.home[name] = action;
    if (declared.dbs[name]) dbs[name] = declared.dbs[name];
  }
  return { columns: manifests.columns, files, dbs, refusals: declared.refusals };
}

module.exports = {
  collectPluginClasses,
  mergePluginRows,
  defaultOwnCheckout,
  MANIFEST_NAME,
  MIGRATE_ACTIONS,
  RESERVED_NAMES,
  REASON_MAX,
};

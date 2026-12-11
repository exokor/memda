'use strict';

// Private/third-party plugins for the core plugin host (packages/shared/plugin-host).
//
//   <root>/plugins/                  OUTSIDE source/, so `update` (which swaps source/) never wipes it
//     package.json                   npm project the plugins are installed into
//     node_modules/<plugin>/         `npm install --prefix <root>/plugins <tarball>`
//     .store/<name>-<version>.tgz    the packed tarball each installed entry came from, and the file
//                                    this project's package.json names as its dependency: npm
//                                    resolves it on every later run, so it is not a cache to delete
//     memda-plugins.json             manifest (schema 2): the specs we installed and what they resolved to
//     config.json                    LEGACY location of the host config; an install
//                                    whose environment resolves elsewhere has it merged in once
//
// A spec is anything `npm install` accepts (git URL with #tag, registry name, local path). The config
// records the RESOLVED package name; the manifest keeps the spec so `update` can re-run npm against it.
// The plugins list deliberately does NOT go into <data>/config.json: that file is CTM's own token file
// and CTM creates it from scratch when it is missing.
//
// (owner decision: ONE config file). The engine no longer writes `<root>/plugins/config.json`; it
// writes the file the plugin HOST reads — `defaultConfigPath({env, home})` from the plugin host, which
// honours `MEMDA_PLUGINS_CONFIG` and otherwise resolves `<home>/.memda/config.json`. The installer sets
// that env var (packages/installer/lib/plugins.js), so an installer-managed install keeps its in-place
// file; a direct/profile-tool run and the host then agree on `~/.memda/config.json`. When an old
// `<root>/plugins/config.json` still holds package names and the resolved host config is a DIFFERENT
// file, they are merged in once (dedup, order kept) and the old file is left where it is.
//
// `link`/`unlink` bind a checkout to its id in the host config's `devOverrides` (never in
// the manifest — the pin stays), and a git spec `add` installs must be PINNED (a tag or a commit sha),
// never a branch or a bare URL.
//
// `add` records a trust tier per entry (`owner` | `pinned` | `verified`); the default is
// `pinned` (integrity required), `verified` also runs `npm audit signatures` after the install.
//
// This engine
// lives in CORE, beside the host it will load a plugin into, so `add` and `update` can run the host's
// own compatibility rule on a plugin's MANIFEST before anything is installed. Nothing is unpacked into
// <pluginsDir>/node_modules until `npm pack` succeeded, the packed package.json passed
// `checkManifest()` (packages/shared/plugin-host/manifest-check.js -- the very rule the load path runs) and the
// plugin declared no local (file:/link:) dependency. The installer keeps a delegating shim.
//
// A plugin that fails to install never fails the core install or update: it is recorded as
// `status: 'failed'` (with the error and, when we know one, a machine `code`), warned about, retried
// by `update`, and shown by `doctor`.

const nodeFs = require('node:fs');
const path = require('node:path');
const { checkManifest, validateSettingsSchema, MANIFEST_CODES, HOST_FEATURES } = require('../plugin-host/manifest-check');
// The host's own state helpers — the disable list, the declared
// settings merge and the 0600 secret file — so `enable`/`disable`/`settings` edit exactly the files
// the loader reads, and a secret is never written into the config file.
const settingsStore = require('../plugin-host/settings');
// The host's own config-path rule (`defaultConfigPath`), required through the host's PUBLIC module
// — never re-implemented here, so the engine writes exactly the file the host will read. (The host does
// not require this package, so there is no cycle.)
const pluginHost = require('../plugin-host');
// A git spec must be pinned (tag/sha), and the trust tier vocabulary shared with the CLI.
const gitPin = require('./git-pin');
const { TRUST_TIERS, DEFAULT_TRUST, normalizeTrust, isRegistrySpec } = require('./trust');

// The installer's own error type, kept identical in name and fields (the installer's `layout.js`
// exports one too; core must not require `packages/installer/`).
class InstallError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InstallError';
  }
}

const MANIFEST_NAME = 'memda-plugins.json';
// Schema 2 adds `version`, `integrity`, `apiVersion` and `changedAt` to an entry. Schema-1 files are
// read as they always were (their entries simply lack the new fields) and written back as schema 2.
const MANIFEST_SCHEMA = 2;
const CONFIG_NAME = 'config.json';
const CLEANUP_TIMEOUT_MS = 30000;
// A manifest entry's `name` is path-joined to reach `node_modules/<name>`, so it
// has to be a real npm package name (`pkg`, or `@scope/pkg`) before it is
// joined: a hand-edited manifest must not be able to name `../../etc`.
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

function isPackageName(name) {
  return typeof name === 'string' && name.length <= 214 && PACKAGE_NAME_RE.test(name);
}

// A plugin that owns a service or any durable runtime state declares
// `memda.cleanup: true` in its installed package.json and exports
// `prepareRemoval({dataDir, execPath})`. `create-memda plugin remove` then runs
// that export in a SHORT, SEPARATE Node process before it touches anything --
// the installer never requires third-party code in-process, and never grows a
// branch for one particular vendor. The payload is two paths (no secret), the
// process must exit 0 to mean "my service is stopped and my state is quiesced",
// and any non-zero exit -- or an explicit `{ok:false}` report -- is `cleanup
// needed`: the manifest, the host config and the npm files are all left exactly
// as they were.
const CLEANUP_DRIVER = [
  "'use strict';",
  "const entry = process.argv[1];",
  "const payload = JSON.parse(process.argv[2]);",
  'function pick(mod) {',
  "  if (mod && typeof mod.prepareRemoval === 'function') return mod.prepareRemoval;",
  "  if (mod && mod.default && typeof mod.default.prepareRemoval === 'function') return mod.default.prepareRemoval;",
  '  return null;',
  '}',
  'Promise.resolve()',
  '  .then(() => pick(require(entry)))',
  '  .then((fn) => {',
  "    if (!fn) { process.stderr.write('the installed plugin exports no prepareRemoval\\n'); process.exit(3); return; }",
  '    return Promise.resolve(fn(payload)).then((result) => {',
  "      if (result && result.ok === false) { process.stderr.write(String(result.error || result.reason || 'cleanup_failed') + '\\n'); process.exit(4); }",
  "      process.stdout.write(JSON.stringify(result === undefined ? { ok: true } : result) + '\\n');",
  '    });',
  '  })',
  "  .catch((err) => { process.stderr.write(String((err && err.message) || err) + '\\n'); process.exit(4); });",
  '',
].join('\n');

function pluginPaths(layout) {
  const dir = layout.pluginsDir || path.join(layout.root, 'plugins');
  return { dir, manifest: path.join(dir, MANIFEST_NAME), config: path.join(dir, CONFIG_NAME), pkg: path.join(dir, 'package.json') };
}

// Env the services (and doctor's plugin probe) run with so the host finds the plugins.
function pluginEnv(layout) {
  const p = pluginPaths(layout);
  return { MEMDA_PLUGINS_CONFIG: p.config, MEMDA_PLUGINS_PATH: p.dir };
}

// ── ONE config file — the one the host reads ───────────────────────────────────────────────
//
// The engine used to write `<root>/plugins/config.json` whatever the environment said. The host reads
// `defaultConfigPath({env, home})`: `MEMDA_PLUGINS_CONFIG` when set (the installer sets it to the
// root's own file), else `<home>/.memda/config.json` (profile tools and a bare host). Every config
// read and write below resolves through this ONE function, so the engine and the host cannot disagree
// about where the plugin list, `pluginsDisabled`, `pluginConfig` and `devOverrides` live.

/** The host config file the caller's environment resolves — the same file the host reads. */
function hostConfigPath(deps) {
  return pluginHost.defaultConfigPath({ env: deps.env || process.env, home: deps.home });
}

/** Add `value` to `list` unless a string already there equals it (first occurrence wins). */
function dedupeStrings(list) {
  const seen = new Set();
  const out = [];
  for (const value of list) {
    if (typeof value !== 'string' || !value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * The package names an OLD `<root>/plugins/config.json` still holds, or `[]`: nothing when
 * that path IS the resolved host config, or the file is absent/unreadable/not JSON. A leftover file is
 * a migration input, never a reason to fail the command.
 */
function legacyConfigPlugins(deps, layout, fs) {
  const legacy = pluginPaths(layout).config;
  if (path.resolve(legacy) === path.resolve(hostConfigPath(deps))) return [];
  let text;
  try {
    text = fs.readFileSync(legacy, 'utf8');
  } catch {
    /* expected: no old config to migrate is the normal case after the first run */
    return [];
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    /* expected: an unreadable old config is not ours to fix, and not a reason to refuse the command */
    return [];
  }
  return Array.isArray(data && data.plugins) ? data.plugins.filter((s) => typeof s === 'string' && s) : [];
}

/**
 * Fold a leftover old-location config's package names into `config.plugins` once: only names not
 * already present are added (dedup, first occurrence wins, order kept), and the caller is told with a
 * one-line note. Returns the config to write.
 */
function mergeLegacyPlugins(deps, layout, config, fs) {
  const legacy = legacyConfigPlugins(deps, layout, fs);
  const present = new Set(Array.isArray(config.plugins) ? config.plugins : []);
  const added = legacy.filter((name) => !present.has(name));
  if (added.length === 0) return config;
  deps.log(`note: merged ${added.length} plugin entr${added.length === 1 ? 'y' : 'ies'} from the old ${pluginPaths(layout).config} into ${hostConfigPath(deps)}`);
  return { ...config, plugins: dedupeStrings([...(Array.isArray(config.plugins) ? config.plugins : []), ...added]) };
}

function expandHome(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

// npm runs with cwd = <root>/plugins, so a relative local path must be made absolute first.
function normalizeSpec(spec, { cwd = process.cwd(), home = require('node:os').homedir() } = {}) {
  const s = String(spec).trim();
  if (!s) throw new InstallError('empty plugin spec');
  if (s.startsWith('file:')) {
    const rest = s.slice('file:'.length).replace(/^\/\//, '');
    return `file:${path.resolve(cwd, expandHome(rest, home))}`;
  }
  if (s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../') || s.startsWith('/') || s === '~' || s.startsWith('~/')) {
    return path.resolve(cwd, expandHome(s, home));
  }
  return s;
}

function readJson(file, fs, what) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
    throw e;
  }
  try { return JSON.parse(text); } catch { throw new InstallError(`${file} is not valid JSON (${what}); fix or remove it`); }
}

function writeJsonAtomic(file, data, fs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function readManifest(layout, fs = nodeFs) {
  const data = readJson(pluginPaths(layout).manifest, fs, 'plugin manifest');
  const plugins = data && Array.isArray(data.plugins) ? data.plugins.filter((e) => e && typeof e.spec === 'string') : [];
  return { schema: MANIFEST_SCHEMA, plugins };
}

function writeManifest(layout, manifest, fs = nodeFs) {
  writeJsonAtomic(pluginPaths(layout).manifest, { schema: MANIFEST_SCHEMA, plugins: manifest.plugins }, fs);
}

function ensurePluginsPackage(layout, fs) {
  const p = pluginPaths(layout);
  fs.mkdirSync(p.dir, { recursive: true });
  if (!fs.existsSync(p.pkg)) {
    writeJsonAtomic(p.pkg, { name: 'memda-plugins', version: '0.0.0', private: true, description: 'Plugins installed by create-memda (managed; use `create-memda plugin`)' }, fs);
  }
}

// ── The tarball we checked is KEPT ─────────────────────────────────────────────────────────
//
// npm installs a local tarball by recording it in <pluginsDir>/package.json as a path relative to
// that project (`"<name>": "file:.store/<name>-<version>.tgz"`) and resolving that path on EVERY
// later run in the project. A cache is not a store: with a cold npm cache -- a fresh machine, a
// copied plugins/ -- a tarball we deleted after installing it leaves the project un-installable.
// So the copy we checked is moved into `<pluginsDir>/.store/` and stays there for as long as the
// manifest entry that names it does.

const STORE_DIR = '.store';

function storeDir(layout) {
  return path.join(pluginPaths(layout).dir, STORE_DIR);
}

// Resolve a manifest entry's recorded tarball ('.store/<file>.tgz') back to an absolute path inside
// the store. Anything that is not a plain file name resolves to null: a hand-edited manifest must
// not be able to point a deletion at a path outside the store.
function storeFilePath(layout, recorded) {
  if (typeof recorded !== 'string' || !recorded) return null;
  const rel = recorded.startsWith(`${STORE_DIR}/`) ? recorded.slice(STORE_DIR.length + 1) : recorded;
  if (!rel || rel === '.' || rel === '..' || rel.includes('/') || rel.includes('\\')) return null;
  return path.join(storeDir(layout), rel);
}

// Move the tarball this run produced out of its per-call pack dir into the store, and return the
// plugins-dir-relative path the manifest records. Called BEFORE `npm install`, because the path npm
// is handed is the path it writes into package.json.
function keepTarball(fs, layout, tarball) {
  const dir = storeDir(layout);
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(tarball);
  const dest = path.join(dir, name);
  if (dest !== tarball) fs.renameSync(tarball, dest);
  return `${STORE_DIR}/${name}`;
}

// Delete one recorded tarball. Best effort, and never anything but the file it names: a store that
// cannot be tidied is not a reason to fail the install or the removal the user asked for.
function removeStoredTarball(deps, layout, recorded) {
  const fs = deps.fs || nodeFs;
  const file = storeFilePath(layout, recorded);
  if (!file) return false;
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    /* expected: a store file we cannot delete (permissions, a racing reader) must not fail the command */
    warn(deps, `could not delete ${recorded} from the plugin store; it can be removed by hand`);
    return false;
  }
}

// ── Pack, then look at what we are about to install ────────────────────────────────────
//
// `npm pack` accepts every spec `npm install` does (a directory, a tarball, a registry name, a git
// URL) and reports the resolved name, version and integrity as JSON -- so one pack tells us the
// package's identity AND lets us read its package.json without running a line of its code. The
// tarball is unpacked by `npm install <tarball>`, so what was checked is exactly what is installed.

// `npm pack --json` prints an array (it can list several packages); the first entry is the spec.
function packInfo(stdout, spec) {
  let parsed;
  try { parsed = JSON.parse(String(stdout || '')); } catch { throw new InstallError(`npm pack ${spec} did not print JSON`); }
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!first || typeof first !== 'object' || typeof first.name !== 'string' || !first.name) {
    throw new InstallError(`npm pack ${spec} reported no package`);
  }
  return first;
}

// The dependencies a package BUNDLES travel inside its tarball
// (`bundleDependencies`, with `bundledDependencies` as npm's legacy alias; `true` means every
// dependency). npm copies them into the tarball's own `node_modules/`, so an install needs neither
// the path they came from nor the registry.
function bundledDependencies(pkgJson) {
  const declared = pkgJson
    ? (pkgJson.bundleDependencies !== undefined ? pkgJson.bundleDependencies : pkgJson.bundledDependencies)
    : undefined;
  if (declared === true) return { all: true, names: new Set() };
  return { all: false, names: new Set(Array.isArray(declared) ? declared.filter((name) => typeof name === 'string') : []) };
}

// A plugin that is to be installable as an artifact must carry its dependencies with it. A
// `file:`/`link:` dependency points at a path that will not exist on the machine that installs it —
// UNLESS the package bundles it: `bundleDependencies: ["<name>"]` is exactly the statement that npm
// ships that dependency inside the tarball, so what lands on the other machine is self-contained and
// this is not a problem to refuse. An unbundled local dependency is still `file_dependency`.
function dependencyProblems(pkgJson) {
  const problems = [];
  const bundled = bundledDependencies(pkgJson);
  for (const field of ['dependencies', 'optionalDependencies']) {
    const declared = pkgJson ? pkgJson[field] : null;
    if (!declared || typeof declared !== 'object') continue;
    for (const [dep, range] of Object.entries(declared)) {
      if (typeof range === 'string' && (range.startsWith('file:') || range.startsWith('link:'))) {
        if (bundled.all || bundled.names.has(dep)) continue;
        problems.push({
          code: 'file_dependency',
          message: `${field}.${dep} is a local path (${range}); an installable plugin must be self-contained (bundle it instead)`,
        });
      }
    }
  }
  return problems;
}

// ── Part C: lifecycle-script consent ─────────────────────────────────────────────
//
// `npm pack` of a git/directory spec runs the package's `prepare`, and `npm install` runs
// preinstall/install/postinstall of the plugin AND of every dependency — third-party code, with no
// consent step. So BOTH npm calls here always run with `--ignore-scripts` (as does `npm uninstall`),
// and an install that the packed manifest says has install scripts is FILES-ONLY by default:
//
//   * the entry records the declared script TEXT and `scriptsApproved: false`, and a warning names
//     the identity to approve;
//   * the scripts run only through `npm rebuild <name>@<version>` inside the plugins dir, for the
//     EXACT identity (`<name>@<version>`, as `npm pack` resolved it) that the caller approved via
//     `allowScripts` — the CLI's `--allow-scripts <name@version>`, the Plugins tab's tick — or that a
//     previous manifest entry recorded for the same identity, so `update` re-applies an approval and
//     a version change needs a fresh one;
//   * `npm rebuild <name>@<version>` runs THAT package's install scripts only: a dependency's
//     scripts run only when its own `<dep>@<version>` is approved too.
//
// A package that ships a `binding.gyp` is in the same class even with no declared script: npm turns
// it into `node-gyp rebuild` as the install script.
const IGNORE_SCRIPTS = '--ignore-scripts';
const INSTALL_SCRIPT_NAMES = ['preinstall', 'install', 'postinstall'];
const GYP_INSTALL_SCRIPT = 'node-gyp rebuild';

/** The install scripts a package.json declares (text), in npm's order; `{}` when it declares none. */
function declaredInstallScripts(pkgJson) {
  const scripts = pkgJson && typeof pkgJson.scripts === 'object' && pkgJson.scripts && !Array.isArray(pkgJson.scripts) ? pkgJson.scripts : {};
  const out = {};
  for (const name of INSTALL_SCRIPT_NAMES) {
    if (typeof scripts[name] === 'string' && scripts[name]) out[name] = scripts[name];
  }
  return out;
}

/** True when the packed manifest says npm would run install scripts for this package. */
function declaresInstallScripts(info) {
  return Object.keys((info && info.scripts) || {}).length > 0 || Boolean(info && info.bindingGyp === true);
}

/** The script names a warning can name, including the implicit node-gyp one. */
function scriptSummary(info) {
  const names = Object.keys((info && info.scripts) || {});
  if (info && info.bindingGyp === true) names.push(`install (${GYP_INSTALL_SCRIPT})`);
  return names.join(', ');
}

/** `<name>@<version>` — the ONE identity an approval names (a version change needs a new approval). */
function scriptIdentity(name, version) {
  return `${name}@${version}`;
}

/** The `<name>@<version>` npm resolved for this package, or null when it reported no version. */
function ownScriptIdentity(info) {
  if (!info || typeof info.name !== 'string' || !info.name || typeof info.version !== 'string' || !info.version) return null;
  return scriptIdentity(info.name, info.version);
}

/**
 * Every identity this run runs install scripts for: the caller's `allowScripts` for THIS run, plus the
 * identities a previous manifest entry recorded (`scriptsApprovedFor`) — which is how `update`
 * re-applies an approval, for the SAME `<name>@<version>` only, so a version change needs a fresh one.
 * Each identity is rebuilt on its own (`npm rebuild <id>`), so a dependency's scripts run only when its
 * own identity is in the list. A carried identity for the package under inspection at ANOTHER version
 * can never match the installed tree again, so it is dropped rather than carried forward forever.
 */
function approvedScriptIdentities(info, previous, allowScripts) {
  const out = [];
  const add = (value) => {
    if (typeof value === 'string' && value && !out.includes(value)) out.push(value);
  };
  for (const value of Array.isArray(allowScripts) ? allowScripts : []) add(value);
  const own = ownScriptIdentity(info);
  const name = info && typeof info.name === 'string' ? info.name : '';
  for (const value of previous && Array.isArray(previous.scriptsApprovedFor) ? previous.scriptsApprovedFor : []) {
    if (name && value.startsWith(`${name}@`) && value !== own) continue;
    add(value);
  }
  return out;
}

/** True when THIS run/entry approves the identity the package under inspection resolved to. */
function approvesOwnScripts(info, previous, allowScripts) {
  const own = ownScriptIdentity(info);
  return own !== null && approvedScriptIdentities(info, previous, allowScripts).includes(own);
}

function scriptsNotRunWarning(identity, info) {
  return `plugin ${identity} declares install scripts (${scriptSummary(info)}) and they were NOT run; `
    + `review them (the entry records the text) and install again with \`--allow-scripts ${identity}\` to run them`;
}

function scriptsFailedWarning(identity, status) {
  return `plugin ${identity}: \`npm rebuild ${identity}\` exited with ${status}, so its install scripts did not run; `
    + `fix the failure and run \`--allow-scripts ${identity}\` again`;
}

/**
 * Run the approved package's OWN install scripts: `npm rebuild <name>@<version>` in the plugins
 * project (`--prefix <pluginsDir>`), never a bare `npm rebuild` (which would build the whole tree).
 * Scripts are ON for this one call — the consent is the identity the caller approved.
 */
function runApprovedScripts(deps, layout, identity) {
  return deps.runLive('npm', ['rebuild', identity, '--prefix', layout.pluginsDir], { cwd: layout.pluginsDir });
}

/**
 * Pack `spec` into a per-call directory inside the store and inspect it, WITHOUT installing anything.
 *
 * Returns `{ spec, name, version, integrity, tarball, manifest: { apiVersion, requiredFeatures,
 * settings, cleanup }, scripts, bindingGyp, compat, problems }`:
 *   * `compat` is `checkManifest()` -- the host's own rule, run with no `exported` (install time has
 *     no module) -- so the caller reports the host's exact code and message;
 *   * `problems` are the refusals the host does not own: a local (`file:`/`link:`) dependency, and
 *     anything `validateSettingsSchema()` reports for `memda.settings`;
 *   * `scripts` (text, `{}` when none) and `bindingGyp` are what npm WOULD run as install scripts
 *     (Part C) -- `npm pack` here always runs with `--ignore-scripts`, so a git/directory
 *     spec's `prepare` never runs at pack time.
 *
 * `npm pack` names the tarball itself (`<name>-<version>.tgz`), so a fresh `.pack-<now>` directory
 * inside `<pluginsDir>/.store/` is what keeps this call's file distinguishable from every other
 * one: a refusal, a failure, or an update that turns out to be unchanged may delete exactly what
 * this call produced and nothing else. The per-call directory is removed on every path EXCEPT
 * success, where the tarball is the caller's to move into the store and install.
 */
function inspect(deps, { spec, cwd, layout }) {
  const fs = deps.fs || nodeFs;
  const runCwd = cwd || deps.cwd || process.cwd();
  const normalized = normalizeSpec(spec, { cwd: runCwd, home: deps.home });
  const staging = path.join(storeDir(layout), `.pack-${deps.now()}`);
  let handedOff = false;
  try {
    fs.mkdirSync(staging, { recursive: true });
    const packed = deps.run('npm', ['pack', normalized, '--json', '--pack-destination', staging, IGNORE_SCRIPTS], { cwd: runCwd });
    if (!packed || packed.status !== 0) {
      const err = new InstallError(`npm pack ${normalized} exited with ${packed ? packed.status : 'no status'}`);
      err.code = 'plugin_pack_failed';
      throw err;
    }
    const info = packInfo(packed.stdout, normalized);
    const tarball = path.join(staging, String(info.filename || `${info.name}-${info.version}.tgz`));
    const read = deps.run('tar', ['-xzf', tarball, '-O', 'package/package.json'], { cwd: staging });
    if (!read || read.status !== 0) {
      const err = new InstallError(`could not read package.json out of ${path.basename(tarball)}`);
      err.code = 'plugin_manifest_unreadable';
      throw err;
    }
    let pkgJson;
    try {
      pkgJson = JSON.parse(String(read.stdout || ''));
    } catch {
      const err = new InstallError(`${info.name}: the packed package/package.json is not valid JSON`);
      err.code = 'plugin_manifest_unreadable';
      throw err;
    }
    const memda = pkgJson && typeof pkgJson.memda === 'object' && pkgJson.memda ? pkgJson.memda : {};
    const result = {
      spec: normalized,
      name: info.name,
      version: info.version,
      integrity: info.integrity || info.shasum || null,
      tarball,
      // Part C: what npm would run as install scripts for THIS tarball. `npm pack --json` lists
      // the tarball's members, so a shipped binding.gyp is visible without unpacking anything.
      scripts: declaredInstallScripts(pkgJson),
      bindingGyp: Array.isArray(info.files) && info.files.some((file) => file && file.path === 'binding.gyp'),
      manifest: {
        apiVersion: memda.apiVersion,
        requiredFeatures: memda.requiredFeatures,
        settings: memda.settings,
        cleanup: memda.cleanup === true,
      },
      compat: checkManifest(pkgJson, { features: HOST_FEATURES }),
      problems: [...dependencyProblems(pkgJson), ...validateSettingsSchema(memda.settings)],
    };
    handedOff = true;
    return result;
  } finally {
    if (!handedOff) fs.rmSync(staging, { recursive: true, force: true });
  }
}

// What the INSTALLED package says about its own removal, read at install time so
// the manifest carries the declaration: `{ cleanup: <boolean> }`, or null
// when the package no longer has readable metadata. Never throws.
function installedCleanupDeclared(layout, name, fs = nodeFs) {
  if (!isPackageName(name)) return null;
  let pkg;
  try {
    pkg = readJson(path.join(layout.pluginsDir, 'node_modules', name, 'package.json'), fs, 'installed plugin package.json');
  } catch {
    return null; /* expected: a package whose metadata is unreadable declares no cleanup */
  }
  if (!pkg || typeof pkg !== 'object') return null;
  return { cleanup: Boolean(pkg.memda && typeof pkg.memda === 'object' && pkg.memda.cleanup === true) };
}

function failedEntry(spec, name, at, message, code) {
  return { spec, name, status: 'failed', ...(code ? { code } : {}), error: message, at };
}

// A refusal from `inspect` we can report without touching node_modules: the host's compat rule, or
// one of the packing problems. Returns null when the package may be installed.
function refusal(info) {
  if (!info.compat.ok) return { code: info.compat.code, error: info.compat.message };
  if (info.problems.length) {
    return { code: 'plugin_not_installable', error: info.problems.map((p) => p.message).join('; ') };
  }
  return null;
}

// ── The trust tier's own refusals ───────────────────────────────────────────────────
//
// The pre-install half of a tier's promise: `pinned` needs the resolved artifact to carry an integrity
// hash (a package with none cannot be pinned to one artifact), and `verified` only audits specs the
// registry resolves (a git URL or a local path has no registry signature to check). `owner` and the
// post-install `npm audit signatures` step are handled by the caller.
function trustRefusalFor(trust, info, spec) {
  if (trust === 'pinned' && !info.integrity) {
    return {
      code: 'trust_integrity_missing',
      error: `plugin ${info.name || spec} resolved without an integrity hash, so a pinned install cannot be verified; install it with --trust owner if you accept that`,
    };
  }
  if (trust === 'verified' && !isRegistrySpec(spec)) {
    return {
      code: 'trust_verified_registry_only',
      error: `--trust verified audits a registry signature, and ${spec} is not a registry spec; install it with --trust pinned or --trust owner`,
    };
  }
  return null;
}

/** Run `npm audit signatures` in the plugins project. The runner is injectable (`deps.runAudit`). */
function runSignatureAudit(deps, layout) {
  const run = deps.runAudit || deps.run;
  return run('npm', ['audit', 'signatures'], { cwd: layout.pluginsDir });
}

/** npm's own words about a failed signature audit, trimmed to the last few lines for the error message. */
function auditFailureText(r) {
  const stdout = r && typeof r.stdout === 'string' ? r.stdout.trim() : '';
  const stderr = r && typeof r.stderr === 'string' ? r.stderr.trim() : '';
  const text = [stdout, stderr].filter(Boolean).join('\n').trim();
  if (!text) return `npm audit signatures exited with ${r ? r.status : 'no status'}`;
  return text.split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 400);
}

// Undo an install a trust check refused: `npm uninstall` the package and drop the store copy this call
// made. Best effort — the caller records the entry as failed, so nothing is left installed or listed.
function rollbackInstall(deps, layout, name, stored, previous) {
  const fs = deps.fs || nodeFs;
  try {
    deps.runLive('npm', ['uninstall', '--prefix', layout.pluginsDir, '--no-audit', '--no-fund', IGNORE_SCRIPTS, name], { cwd: layout.pluginsDir });
  } catch {
    /* expected: rollback is best effort; the returned failed entry is what the caller reports */
  }
  if (isPackageName(name)) fs.rmSync(path.join(layout.pluginsDir, 'node_modules', name), { recursive: true, force: true });
  discardUnclaimedStoreFile(deps, layout, stored, previous);
}

// Install one already-inspected package (and remove its pack dir, whatever happens).
function installInspected(deps, layout, spec, previous, info, allowScripts, trust = DEFAULT_TRUST) {
  const fs = deps.fs || nodeFs;
  const at = new Date(deps.now()).toISOString();
  // The store copy this call produced, when it got far enough to make one: a failure may delete it
  // only if no record already owns it (see `previous.tarball` below).
  let stored = null;
  try {
    const refused = refusal(info);
    if (refused) return failedEntry(spec, info.name, at, refused.error, refused.code);
    // The tier's pre-install rule (pinned needs an integrity hash; verified needs a registry
    // spec). Nothing is installed for a refusal.
    const untrusted = trustRefusalFor(trust, info, spec);
    if (untrusted) return failedEntry(spec, info.name, at, untrusted.error, untrusted.code);
    ensurePluginsPackage(layout, fs);
    // The package is installed FROM THE TARBALL we just inspected: what was checked is what lands.
    // It moves into the store FIRST, because npm writes the path it is given into package.json and
    // every later `npm install` in this project resolves it.
    stored = keepTarball(fs, layout, info.tarball);
    const tarball = path.join(storeDir(layout), path.basename(info.tarball));
    // Part C: the install itself is ALWAYS scripts-off -- `npm install` would otherwise run the
    // plugin's AND every dependency's preinstall/install/postinstall. The plugin's own scripts are
    // run below, and only for an identity the caller approved.
    const r = deps.runLive('npm', ['install', '--prefix', layout.pluginsDir, '--no-audit', '--no-fund', IGNORE_SCRIPTS, tarball], { cwd: layout.pluginsDir });
    if (r.status !== 0) {
      discardUnclaimedStoreFile(deps, layout, stored, previous);
      return failedEntry(spec, info.name, at, `npm install ${info.name} exited with ${r.status}`);
    }
    if (!fs.existsSync(path.join(layout.pluginsDir, 'node_modules', info.name, 'package.json'))) {
      discardUnclaimedStoreFile(deps, layout, stored, previous);
      return failedEntry(spec, info.name, at, `npm reported success but node_modules/${info.name} is missing`);
    }
    // `verified`: confirm the registry signature AFTER the install, and roll the files back if it
    // does not hold. The runner is injectable (`deps.runAudit`); a real run is `npm audit signatures`
    // in the plugins project.
    if (trust === 'verified') {
      const audit = runSignatureAudit(deps, layout);
      if (!audit || audit.status !== 0) {
        rollbackInstall(deps, layout, info.name, stored, previous);
        return failedEntry(spec, info.name, at, `npm audit signatures failed: ${auditFailureText(audit)}`, 'trust_signatures_failed');
      }
    }
    // A plugin that owns runtime state declares it here, so a later removal
    // knows it must ask the plugin to clean up -- even if the files are gone by
    // then (in which case removal is refused rather than assumed safe).
    const declared = installedCleanupDeclared(layout, info.name, fs);
    // Once a plugin has been recorded as requiring cleanup, only a completed
    // removal clears that: an update whose fresh metadata no longer declares it
    // (or cannot be read) must not silently turn a participating plugin into an
    // unmanaged one.
    const cleanupRequired = Boolean(declared && declared.cleanup) || Boolean(previous && previous.cleanupRequired === true);
    const entry = {
      spec,
      name: info.name,
      version: info.version === undefined ? null : info.version,
      integrity: info.integrity || null,
      apiVersion: info.manifest.apiVersion === undefined ? null : info.manifest.apiVersion,
      status: 'installed',
      at,
      // The durable copy this record owns: the file `remove` deletes and a later `update` replaces.
      tarball: stored,
      // The tier this entry was installed under, so `list`/`doctor` show it and a later `update`
      // re-applies the same promise. Schema 2 tolerates the extra field (readers keep unknown keys).
      trust: trust || DEFAULT_TRUST,
    };
    // `changedAt` is the last time the installed CONTENT changed; an install whose integrity is the
    // recorded one (or the first install of this record) is not a content change.
    if (!previous || !previous.integrity || previous.integrity !== entry.integrity) entry.changedAt = at;
    if (cleanupRequired) entry.cleanupRequired = true;
    // Part C: the install above ran with `--ignore-scripts`, so a plugin whose manifest says
    // npm would run install scripts records the TEXT and stays unapproved until an approval names its
    // exact `<name>@<version>` -- either this run's `allowScripts` or the same identity a previous
    // entry recorded (which is how `update` re-applies one).
    const own = ownScriptIdentity(info);
    const declares = declaresInstallScripts(info);
    const approvals = approvedScriptIdentities(info, previous, allowScripts);
    if (declares) {
      entry.scripts = info.scripts || {};
      if (info.bindingGyp === true) entry.bindingGyp = true;
      entry.scriptsApproved = false;
    }
    if (approvals.length) {
      // The exact identities this approval covers, so a later `update` re-applies them — and only
      // them: an identity the approval does not name never has its scripts run.
      entry.scriptsApprovedFor = approvals;
      for (const identity of approvals) {
        const rebuilt = runApprovedScripts(deps, layout, identity);
        if (rebuilt && rebuilt.status === 0) {
          if (declares && identity === own) entry.scriptsApproved = true;
        } else {
          warn(deps, scriptsFailedWarning(identity, rebuilt ? rebuilt.status : 'no status'));
        }
      }
    }
    if (declares && own && !approvals.includes(own)) warn(deps, scriptsNotRunWarning(own, info));
    // The copy this entry replaced is now referenced by nothing (npm rewrote package.json to the new
    // one): delete it, unless the entry it replaced IS this same file.
    if (previous && previous.tarball && previous.tarball !== stored) removeStoredTarball(deps, layout, previous.tarball);
    return entry;
  } catch (e) {
    discardUnclaimedStoreFile(deps, layout, stored, previous);
    return failedEntry(spec, info.name, at, String((e && e.message) || e));
  }
}

// A failed install must not leave the tarball it just stored behind -- unless a live record already
// points at that file (the same name and version, re-packed with different content), which belongs
// to the previous copy and is the only thing keeping THAT copy installable.
function discardUnclaimedStoreFile(deps, layout, stored, previous) {
  if (!stored || (previous && previous.tarball === stored)) return;
  removeStoredTarball(deps, layout, stored);
}

// Pack and install one spec, cleaning this call's pack dir up either way. Never throws for npm/plugin
// problems: returns a manifest entry. `trust` is the tier the entry is installed under.
function installOne(deps, layout, spec, previous, allowScripts, trust) {
  const fs = deps.fs || nodeFs;
  const at = new Date(deps.now()).toISOString();
  let info;
  try {
    info = inspect(deps, { spec, cwd: deps.cwd, layout });
  } catch (e) {
    return failedEntry(spec, (previous && previous.name) || null, at, String((e && e.message) || e), e && e.code);
  }
  try {
    return installInspected(deps, layout, spec, previous, info, allowScripts, trust);
  } finally {
    fs.rmSync(path.dirname(info.tarball), { recursive: true, force: true });
  }
}

// Make the HOST config file (`hostConfigPath(deps)`, not a hardcoded <pluginsDir>/config.json)
// list exactly the installed managed plugins, keeping any entries the user added by hand and folding
// in a leftover config once. `managedNames` = every name this installer has ever put there (so
// removed ones go).
function syncConfig(deps, layout, manifest, managedNames, fs = nodeFs) {
  const file = hostConfigPath(deps);
  const raw = readJson(file, fs, 'plugin config') || {};
  const config = mergeLegacyPlugins(deps, layout, raw, fs);
  const current = manifest.plugins.filter((e) => e.status === 'installed' && e.name).map((e) => e.name);
  const drop = new Set([...managedNames, ...current]);
  const kept = (Array.isArray(config.plugins) ? config.plugins : []).filter((s) => !(typeof s === 'string' && drop.has(s)));
  const next = { ...config, plugins: [...kept, ...current] };
  if (next.plugins.length === 0 && !fs.existsSync(file)) return next;
  writeJsonAtomic(file, next, fs);
  return next;
}

// A re-install that fails for a plugin that was installed before must not drop the working copy: keep the
// previous installed record (so syncConfig still lists it) and note the failure in lastUpdateError.
function keepPreviousOnFailure(entry, prev) {
  if (entry.status !== 'failed' || !prev || prev.status !== 'installed' || !prev.name) return entry;
  const { lastUpdateError, lastUpdateAt, ...kept } = prev;
  return { ...kept, lastUpdateError: entry.error, lastUpdateAt: entry.at };
}

function warn(deps, message) { (deps.warn || deps.log)(`warning: ${message}`); }

function describeFailure(entry) { return `plugin ${entry.spec} was not installed: ${entry.error}`; }

function persist(deps, layout, manifest, managedNames) {
  const fs = deps.fs || nodeFs;
  writeManifest(layout, manifest, fs);
  syncConfig(deps, layout, manifest, managedNames, fs);
}

function upsert(manifest, entry) {
  const i = manifest.plugins.findIndex((e) => e.spec === entry.spec || (entry.name && e.name === entry.name));
  if (i >= 0) manifest.plugins[i] = entry; else manifest.plugins.push(entry);
}

// Install specs and record them. Returns the entries (installed or failed); throws only for a broken
// manifest, an unusable trust tier, or an unpinned git spec — those are refused BEFORE anything
// is written). `allowScripts` is the caller's approved lifecycle-script identities
// (`['<name>@<version>']`); every install runs with `--ignore-scripts` whatever it says.
// `trust` is the trust tier for this run (undefined ⇒ `pinned`).
function addPlugins(deps, { layout, specs, cwd = deps.cwd || process.cwd(), allowScripts, trust }) {
  const fs = deps.fs || nodeFs;
  const normalised = normalizeTrust(trust);
  if (!normalised.ok) {
    const err = new InstallError(normalised.message);
    err.code = 'trust_invalid';
    throw err;
  }
  const tier = normalised.trust;
  // A git spec must be pinned (a tag or a commit sha). Check EVERY spec up front, so an unpinned
  // one refuses the whole command before a single file is written — no pack, no install, no manifest.
  const normalizedSpecs = specs.map((raw) => normalizeSpec(raw, { cwd, home: deps.home }));
  for (const spec of normalizedSpecs) {
    if (!gitPin.isGitSpec(spec)) continue;
    const pin = gitPin.checkGitPin(deps, spec);
    if (!pin.ok) {
      const err = new InstallError(pin.message);
      err.code = pin.code;
      throw err;
    }
    deps.log(`Plugin ${spec} is pinned at ${pin.ref} (${pin.kind}).`);
  }
  const manifest = readManifest(layout, fs);
  const managed = manifest.plugins.map((e) => e.name).filter(Boolean);
  const results = [];
  for (const spec of normalizedSpecs) {
    deps.log(`Installing plugin ${spec} ...`);
    const prev = manifest.plugins.find((e) => e.spec === spec);
    const attempt = installOne(deps, layout, spec, prev, allowScripts, tier);
    if (attempt.status === 'failed') warn(deps, describeFailure(attempt));
    const entry = keepPreviousOnFailure(attempt, prev);
    upsert(manifest, entry);
    results.push(entry);
  }
  persist(deps, layout, manifest, managed);
  return results;
}

// Re-run pack against every recorded spec (retrying failed ones). An entry whose packed integrity is
// the recorded one is already current: it is kept as it is and npm is never run for it -- except when
// this run approves install scripts the entry has not honoured yet, which needs the install
// path to run them.
// `allowScripts` approves lifecycle scripts by `<name>@<version>`, exactly as `add` does; an approval
// a previous entry recorded carries to the same identity without it.
function updatePlugins(deps, { layout, allowScripts }) {
  const fs = deps.fs || nodeFs;
  const manifest = readManifest(layout, fs);
  if (manifest.plugins.length === 0) return [];
  const managed = manifest.plugins.map((e) => e.name).filter(Boolean);
  const results = manifest.plugins.map((prev) => {
    deps.log(`Updating plugin ${prev.spec} ...`);
    let info;
    try {
      info = inspect(deps, { spec: prev.spec, cwd: deps.cwd, layout });
    } catch (e) {
      const attempt = failedEntry(prev.spec, prev.name || null, new Date(deps.now()).toISOString(), String((e && e.message) || e), e && e.code);
      warn(deps, `${describeFailure(attempt)} (the previous copy, if any, is still in place)`);
      return keepPreviousOnFailure(attempt, prev);
    }
    // An already-current plugin keeps its record and npm is not run for it -- UNLESS this run is the
    // approval of install scripts the entry has not honoured yet: the reinstall is what runs
    // them, and it is the only way an operator can approve a plugin that was installed files-only.
    const pendingApproval = declaresInstallScripts(info)
      && !(prev.scriptsApproved === true && prev.version === info.version)
      && approvesOwnScripts(info, prev, allowScripts);
    if (prev.status === 'installed' && prev.integrity && prev.integrity === (info.integrity || null) && !refusal(info) && !pendingApproval) {
      fs.rmSync(path.dirname(info.tarball), { recursive: true, force: true });
      const { lastUpdateError, lastUpdateAt, ...kept } = prev;
      return kept;
    }
    // Re-apply the tier the entry was installed under (an entry with none is `pinned`).
    const attempt = installInspected(deps, layout, prev.spec, prev, info, allowScripts, prev.trust || DEFAULT_TRUST);
    fs.rmSync(path.dirname(info.tarball), { recursive: true, force: true });
    if (attempt.status === 'failed') warn(deps, `${describeFailure(attempt)} (the previous copy, if any, is still in place)`);
    return keepPreviousOnFailure(attempt, prev);
  });
  persist(deps, layout, { ...manifest, plugins: results }, managed);
  return results;
}

// What an `update` run did, for a caller that wants to report it (the CLI): `entries` is what
// updatePlugins returned, `previous` the manifest it started from.
function updateSummary(entries, previous) {
  const summary = { updated: [], unchanged: [], failed: [] };
  const before = new Map((previous || []).map((e) => [e.name || e.spec, e]));
  for (const entry of entries || []) {
    const name = entry.name || entry.spec;
    if (entry.status !== 'installed') { summary.failed.push({ name, error: entry.error }); continue; }
    // A failure that kept the previous copy is still a failure: the record only looks installed.
    if (entry.lastUpdateError) { summary.failed.push({ name, error: entry.lastUpdateError }); continue; }
    const prev = before.get(name);
    if (prev && prev.integrity && prev.integrity === entry.integrity) { summary.unchanged.push(name); continue; }
    summary.updated.push({ name, from: (prev && prev.version) || null, to: entry.version || null });
  }
  return summary;
}

function removePlugin(deps, { layout, target }) {
  const fs = deps.fs || nodeFs;
  const manifest = readManifest(layout, fs);
  // A record is named by its package name, by the spec it was installed from, or by the
  // `memda.id` the installed package declares (read from its package.json, never require()d).
  const entry = manifest.plugins.find((e) => e.name === target || e.spec === target)
    || manifest.plugins.find((e) => {
      const pkg = readInstalledPackage(layout, e.name, fs);
      return pkg !== null && pluginIdOf(pkg, e.name) === target;
    });
  if (!entry) throw new InstallError(`no plugin "${target}" is recorded (see \`create-memda plugin list\`)`);
  // A recorded name that is not a package name is a broken record, not one we
  // can act on: it is never path-joined, never handed to npm and never given to
  // the cleanup hook. Refused before ANY action, with the manifest, the host
  // config and the files left exactly as they are.
  if (entry.name !== null && entry.name !== undefined && !isPackageName(entry.name)) {
    const err = new InstallError(
      `plugin record "${entry.name}" is not a valid package name (pkg or @scope/pkg); ` +
        `nothing was removed and no cleanup was attempted. Fix or remove the record in ${MANIFEST_NAME} by hand.`,
    );
    err.code = 'plugin_record_invalid';
    throw err;
  }
  // The RESOLVED id the package declares (`memda.id`), read from the INSTALLED package.json
  // BEFORE anything deletes it. `npm uninstall <pkg>` below drops `node_modules/<pkg>`, so reading it
  // after the uninstall always missed the declared id and left the id-keyed state
  // (`secrets/plugins/<id>.json`, `pluginConfig[<id>]`) orphaned for a package whose `memda.id`
  // differs from its package name. Read once here, from the pristine install, and reuse below.
  const installedPkg = entry.name ? readInstalledPackage(layout, entry.name, fs) : null;
  // Nothing is uninstalled until the plugin's own cleanup succeeded: a plugin
  // whose files vanish while its service still runs is worse than one that
  // refuses to go.
  const cleanup = runPluginCleanup(deps, layout, entry);
  if (!cleanup.ok) {
    const err = new InstallError(
      `plugin ${entry.name || entry.spec} needs cleanup before it can be removed: ${cleanup.error}. ` +
        `Its files were kept; fix or stop it and run \`create-memda plugin remove ${target}\` again.`,
    );
    err.code = 'plugin_cleanup_needed';
    err.cleanup = cleanup;
    throw err;
  }
  if (entry.name) {
    // `--ignore-scripts` for the same reason as install: `npm uninstall` would otherwise run
    // the package's preuninstall/uninstall/postuninstall scripts, which is third-party code the
    // operator never consented to. A plugin that owns a service quiesces it through prepareRemoval
    // (above), not through an uninstall script.
    const r = deps.runLive('npm', ['uninstall', '--prefix', layout.pluginsDir, '--no-audit', '--no-fund', IGNORE_SCRIPTS, entry.name], { cwd: layout.pluginsDir });
    if (r.status !== 0) throw new InstallError(`npm uninstall ${entry.name} failed`);
  }
  // npm just dropped the dependency from package.json, so nothing resolves this tarball any more:
  // it goes with the record. (Only the file this entry names -- a legacy record has none.)
  removeStoredTarball(deps, layout, entry.tarball);
  const managed = manifest.plugins.map((e) => e.name).filter(Boolean);
  persist(deps, layout, { ...manifest, plugins: manifest.plugins.filter((e) => e !== entry) }, managed);
  // The plugin's own state goes with it — its settings section and its 0600
  // secret file. The keys are the ids a settings write could have used: the name the manifest
  // resolved, the name/spec the caller removed by (a record with no resolved name has neither), and
  // The RESOLVED id the package declares, which is what a settings write actually keys on.
  const stateKeys = [entry.name, target];
  if (installedPkg) stateKeys.push(pluginIdOf(installedPkg, entry.name));
  removePluginState(deps, layout, stateKeys);
  return cleanup.ran ? { ...entry, cleanup: cleanup.result } : entry;
}

// ── per-plugin state the operator changes without hand-editing files ───────────────
//
// Every function here is a PURE FILE EDIT on files the host already reads: the HOST config file (
// `hostConfigPath(deps)` — the `plugins` list, `pluginsDisabled`, `pluginConfig` and `devOverrides`)
// and `<home>/secrets/plugins/<id>.json`. That is deliberate — the service does not have to be
// running, which is the recovery path for a plugin that crashes boot — and the host caches
// nothing, so an edit is visible at its next read. A plugin that is ALREADY loaded keeps running
// until the process restarts, which is what `restartRequired` reports (there is no hot load).

/**
 * The plugin home = the directory holding the host config file. It follows the
 * caller's environment/home through `hostConfigPath`, so secrets sit beside the config the host reads
 * (the shared helper resolves the same directory the host's `pluginHome()` does).
 */
function pluginHomeFor(deps, layout) {
  return path.dirname(hostConfigPath(deps));
}

/** The host config file as an object; a missing file is an empty one. */
function readHostConfig(deps, layout, fs) {
  return readJson(hostConfigPath(deps), fs, 'plugin config') || {};
}

// ── A plugin's ID, and naming a plugin by id or by package name ──────────
//
// `package.json` may declare `memda.id` (OPTIONAL). The host keys `api.config`/`api.secrets` by the
// module's exported id — which `checkManifest` refuses to let disagree with a present `memda.id` — so
// the engine resolves a plugin's id from `memda.id`, FALLING BACK to the package name, and every
// per-plugin file it writes (`pluginConfig[<id>]`, `secrets/plugins/<id>.json`) is keyed by that
// resolved id. Callers may name a plugin by package name, by the spec the manifest recorded, or by
// its id. Meta comes from `package.json` on disk, never from `require()`.

/** The plugin's id: `memda.id` when it declares one, else its package name. */
function pluginIdOf(pkg, fallbackName) {
  const memda = pkg && typeof pkg.memda === 'object' && pkg.memda && !Array.isArray(pkg.memda) ? pkg.memda : {};
  return typeof memda.id === 'string' && memda.id ? memda.id : fallbackName;
}

/** The installed package.json of a recorded name, or null (unreadable/absent/invalid — never throws). */
function readInstalledPackage(layout, name, fs = nodeFs) {
  if (!isPackageName(name)) return null;
  const dir = path.join(layout.pluginsDir, 'node_modules', name);
  if (!fs.existsSync(dir)) return null;
  try {
    const pkg = readJson(path.join(dir, 'package.json'), fs, 'installed plugin package.json');
    return pkg && typeof pkg === 'object' ? pkg : null;
  } catch {
    /* expected: unreadable metadata is a package we cannot name, not a crash */
    return null;
  }
}

/**
 * The installed package a request names, or null: `{ name, id, dir, pkg }`. `name` is the argument
 * itself when it is a package name, else the package the manifest recorded for the spec; the lookup then
 * matches on the resolved id too. In-tree `plugins/*` are out of scope (they are not installed, so
 * there is no package.json here to read).
 */
function resolveInstalledPackage(layout, id, fs = nodeFs) {
  const candidates = [];
  const add = (name, exact) => {
    if (isPackageName(name) && !candidates.some((c) => c.name === name)) candidates.push({ name, exact });
  };
  if (isPackageName(id)) add(id, true);
  for (const entry of readManifest(layout, fs).plugins) add(entry.name, entry.spec === id || entry.name === id);
  for (const { name, exact } of candidates) {
    const pkg = readInstalledPackage(layout, name, fs);
    if (!pkg) continue;
    const resolvedId = pluginIdOf(pkg, name);
    if (exact || resolvedId === id) {
      return { name, id: resolvedId, dir: path.join(layout.pluginsDir, 'node_modules', name), pkg };
    }
  }
  return null;
}

/**
 * Turn one plugin on or off by PACKAGE NAME — the only name the loader can match before
 * `require()` — by editing `pluginsDisabled` and nothing else. There is no "is it installed?" check:
 * in-tree (`plugins/*`) plugins are disabled by their package name too, and a name that is not
 * installed yet is harmless to list. The caller may pass the plugin's declared `memda.id`
 * instead, which resolves to the package name first.
 */
function setEnabled(deps, { layout, name, enabled }) {
  const fs = deps.fs || nodeFs;
  let resolved = name;
  try {
    const installed = resolveInstalledPackage(layout, name, fs);
    if (installed) resolved = installed.name;
  } catch {
    /* expected: a manifest we cannot read names nothing, so the argument is used as given */
  }
  if (!isPackageName(resolved)) {
    throw new InstallError(`"${name}" is not a package name (pkg or @scope/pkg); pass the plugin's package name or the id it declares`);
  }
  const config = mergeLegacyPlugins(deps, layout, readHostConfig(deps, layout, fs), fs);
  const listed = (Array.isArray(config.pluginsDisabled) ? config.pluginsDisabled : [])
    .filter((s) => typeof s === 'string' && s.trim() && s !== resolved);
  writeJsonAtomic(hostConfigPath(deps), { ...config, pluginsDisabled: enabled ? listed : [...listed, resolved] }, fs);
  return { name: resolved, enabled: Boolean(enabled), restartRequired: true };
}

// The installed package a settings request names (its package name, the spec the manifest
// recorded, or its declared `memda.id`). An id none of them knows is `plugin_not_found`.
function resolveSettingsTarget(layout, id, fs = nodeFs) {
  const installed = resolveInstalledPackage(layout, id, fs);
  if (!installed) return null;
  const memda = installed.pkg.memda && typeof installed.pkg.memda === 'object' && !Array.isArray(installed.pkg.memda) ? installed.pkg.memda : {};
  const schema = memda.settings && typeof memda.settings === 'object' && !Array.isArray(memda.settings) ? memda.settings : {};
  return { id: installed.id, name: installed.name, dir: installed.dir, schema };
}

function notFound(id) {
  const err = new InstallError(`no installed plugin "${id}" (see \`create-memda plugin list\`)`);
  err.code = 'plugin_not_found';
  return err;
}

function settingsInvalid(message) {
  const err = new InstallError(`${MANIFEST_CODES.SETTINGS_INVALID}: ${message}`);
  err.code = MANIFEST_CODES.SETTINGS_INVALID;
  return err;
}

// One value against its declaration, with the key NAMED in every refusal so a form can point
// at the field. `null` is the delete signal and is always allowed.
function validateSettingValue(key, declaration, value) {
  if (value === null || value === undefined) return null;
  const type = declaration.type;
  if ((type === 'string' || type === 'number' || type === 'boolean') && typeof value !== type) {
    return `"${key}" must be a ${type} (got ${JSON.stringify(value)})`;
  }
  if (Array.isArray(declaration.enum) && !declaration.enum.includes(value)) {
    return `"${key}" must be one of ${declaration.enum.map((v) => JSON.stringify(v)).join(', ')}`;
  }
  if (typeof declaration.pattern === 'string') {
    let pattern = null;
    try { pattern = new RegExp(declaration.pattern); } catch { return `"${key}" has an unusable "pattern" declaration (${JSON.stringify(declaration.pattern)})`; }
    if (!pattern.test(String(value))) return `"${key}" must match ${declaration.pattern}`;
  }
  if (typeof value === 'number') {
    if (typeof declaration.minimum === 'number' && value < declaration.minimum) return `"${key}" must be at least ${declaration.minimum}`;
    if (typeof declaration.maximum === 'number' && value > declaration.maximum) return `"${key}" must be at most ${declaration.maximum}`;
  }
  return null;
}

/**
 * The declared schema and the current values. A SECRET is reported as `{ set: true|false }` and
 * NEVER as its value: a page cannot echo what it was never sent, and `--json` output is
 * equally safe to paste into a bug report.
 */
function getSettings(deps, { layout, id }) {
  const fs = deps.fs || nodeFs;
  const target = resolveSettingsTarget(layout, id, fs);
  if (!target) throw notFound(id);
  // Read the RESOLVED id's files, so `settings voice` and `settings memda-plugin-voice` see
  // exactly what the host does when it keys api.config/api.secrets by the module's exported id.
  const secrets = settingsStore.readSecrets(target.id, { home: pluginHomeFor(deps, layout), fs });
  const sections = readHostConfig(deps, layout, fs).pluginConfig;
  const stored = sections && typeof sections === 'object' && sections[target.id] && typeof sections[target.id] === 'object' ? sections[target.id] : {};
  const values = {};
  for (const [key, declaration] of Object.entries(target.schema)) {
    if (declaration && declaration.secret === true) values[key] = { set: Object.prototype.hasOwnProperty.call(secrets, key) };
  }
  for (const [key, value] of Object.entries(stored)) {
    if (values[key]) continue; // a declared secret comes only from the 0600 file, never from here
    values[key] = value;
  }
  return { schema: target.schema, values };
}

/**
 * Validate every named key against the declaration, then write — a secret into the 0600
 * file, the rest into `pluginConfig[id]` in the host config. `null` deletes a key. Nothing that was
 * not named is touched, and no secret value ever reaches the config file. The host re-reads both
 * files at its next call, so a settings write needs no restart.
 */
function setSettings(deps, { layout, id, values }) {
  const fs = deps.fs || nodeFs;
  const target = resolveSettingsTarget(layout, id, fs);
  if (!target) throw notFound(id);
  const secrets = {};
  const plain = {};
  const saved = [];
  for (const [key, value] of Object.entries(values || {})) {
    const declaration = target.schema[key];
    if (!declaration || typeof declaration !== 'object') throw settingsInvalid(`"${key}" is not a declared setting of ${target.id}`);
    const problem = validateSettingValue(key, declaration, value);
    if (problem) throw settingsInvalid(problem);
    if (declaration.secret === true) secrets[key] = value;
    else plain[key] = value;
    saved.push(key);
  }
  if (saved.length === 0) return { saved, restartRequired: false };
  // Both files are keyed by the RESOLVED id — the same key the host reads.
  if (Object.keys(secrets).length) settingsStore.writeSecrets(target.id, secrets, { home: pluginHomeFor(deps, layout), fs });
  if (Object.keys(plain).length) writePluginConfigValues(deps, layout, target.id, plain, fs);
  return { saved, restartRequired: false };
}

// `pluginConfig[id]` is the host config's per-plugin settings section. Merge the named keys in
// (a `null` value removes its key) and leave every other section — and the `plugins` list — as it is.
function writePluginConfigValues(deps, layout, id, values, fs = nodeFs) {
  const config = readHostConfig(deps, layout, fs);
  const sections = config.pluginConfig && typeof config.pluginConfig === 'object' ? { ...config.pluginConfig } : {};
  const section = sections[id] && typeof sections[id] === 'object' ? { ...sections[id] } : {};
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined) delete section[key];
    else section[key] = value;
  }
  if (Object.keys(section).length) sections[id] = section;
  else delete sections[id];
  writeJsonAtomic(hostConfigPath(deps), { ...config, pluginConfig: sections }, fs);
}

// Delete the per-plugin state a removal owns: `pluginConfig[<id>]` in the host config, and the 0600
// secret file. An absent section or file is not an error — most plugins have neither.
function removePluginState(deps, layout, ids) {
  const fs = deps.fs || nodeFs;
  const keys = [...new Set(ids.filter((v) => typeof v === 'string' && v))];
  if (keys.length === 0) return;
  const home = pluginHomeFor(deps, layout);
  for (const key of keys) {
    const file = settingsStore.secretsFile(key, { home });
    if (file) fs.rmSync(file, { force: true });
  }
  const config = readHostConfig(deps, layout, fs);
  if (!config.pluginConfig || typeof config.pluginConfig !== 'object') return;
  const sections = { ...config.pluginConfig };
  let changed = false;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(sections, key)) {
      delete sections[key];
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(hostConfigPath(deps), { ...config, pluginConfig: sections }, fs);
}

// ── Dev link/unlink — the Terraform-style `dev_overrides` escape hatch ────────────────
//
// `link <dir>` binds a CHECKOUT to its plugin id in the host config's `devOverrides`, so the host runs
// the directory straight instead of the installed copy. Two invariants:
//   * the manifest is NEVER touched (`memda-plugins.json` keeps the pin, and `update` is unaffected) —
//     so unlink restores the config exactly and nothing has to be un-installed;
//   * the directory is checked with the SAME `checkManifest()` the load path runs, so a directory the
//     host would refuse is never linked.
// `unlink <id>` removes the key; an id that is not there is a refusal and nothing is written.

const DEV_OVERRIDES_KEY = 'devOverrides';

/** The directory's package.json as an object, or an InstallError (`plugin_manifest_unreadable`). */
function readLinkedPackageJson(fs, dir) {
  const pkg = readJson(path.join(dir, 'package.json'), fs, 'plugin package.json');
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    const err = new InstallError(`${dir} has no readable package.json, so it is not a plugin directory`);
    err.code = 'plugin_manifest_unreadable';
    throw err;
  }
  return pkg;
}

/** The `devOverrides` object from a config, or `{}` (a malformed one is treated as empty). */
function devOverridesOf(config) {
  const value = config && config[DEV_OVERRIDES_KEY];
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

/**
 * Bind `dir` (a plugin checkout) to its id in the host config's `devOverrides`, after running the
 * host's own manifest check on the directory. Returns `{ id, dir, configPath, restartRequired }`.
 */
function linkPlugin(deps, { layout, dir }) {
  const fs = deps.fs || nodeFs;
  const resolved = path.resolve(deps.cwd || process.cwd(), String(dir));
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    const err = new InstallError(`${resolved} is not a directory`);
    err.code = 'plugin_dir_missing';
    throw err;
  }
  const pkg = readLinkedPackageJson(fs, real);
  // The host's own rule, run on the directory's manifest (no `exported`: linking never requires code).
  const compat = checkManifest(pkg, { features: HOST_FEATURES });
  if (!compat.ok) {
    const err = new InstallError(compat.message);
    err.code = compat.code;
    throw err;
  }
  const id = pluginIdOf(pkg, typeof pkg.name === 'string' ? pkg.name : undefined);
  if (typeof id !== 'string' || !id) {
    const err = new InstallError(`${path.join(real, 'package.json')} declares no id or package name to link`);
    err.code = 'plugin_id_missing';
    throw err;
  }
  const file = hostConfigPath(deps);
  // Write the HOST config (and fold in a leftover old-location config once). The manifest is
  // never touched — the pin stays.
  const config = mergeLegacyPlugins(deps, layout, readJson(file, fs, 'plugin config') || {}, fs);
  writeJsonAtomic(file, { ...config, [DEV_OVERRIDES_KEY]: { ...devOverridesOf(config), [id]: real } }, fs);
  return { id, dir: real, configPath: file, restartRequired: true };
}

/**
 * Remove the dev link for `id`. An id with no recorded link is a refusal (`dev_override_not_found`)
 * and nothing is written.
 */
function unlinkPlugin(deps, { layout, id }) {
  const fs = deps.fs || nodeFs;
  const file = hostConfigPath(deps);
  const config = readJson(file, fs, 'plugin config') || {};
  const overrides = devOverridesOf(config);
  if (!Object.prototype.hasOwnProperty.call(overrides, id)) {
    const err = new InstallError(`no dev link "${id}" is recorded in ${file} (see \`plugin list\`)`);
    err.code = 'dev_override_not_found';
    throw err;
  }
  delete overrides[id];
  const next = { ...config };
  if (Object.keys(overrides).length === 0) delete next[DEV_OVERRIDES_KEY];
  else next[DEV_OVERRIDES_KEY] = overrides;
  writeJsonAtomic(file, next, fs);
  return { id, configPath: file, restartRequired: true };
}

// Resolve the INSTALLED module for a recorded plugin name: its directory under
// <root>/plugins/node_modules, its package.json, and -- only for a plugin that
// declares `memda.cleanup: true` -- its entry (`main`, else index.js).
//
// Two path rules, both lexical (no realpath: a local-path install is a symlink
// into the plugins project, and following it would move the boundary):
//   * the name must be a real npm package name before it is path-joined;
//   * the entry must stay inside the plugin's OWN package directory, not merely
//     inside <root>/plugins -- `main: '../other/index.js'` is a broken record,
//     not an instruction to run another package's code.
// A plugin that declares nothing is never resolved further, so its removal
// behaves exactly as it did before.
function resolveInstalledPlugin(layout, name, fs = nodeFs) {
  if (!name) return { ok: false, error: 'the manifest entry records no resolved package name' };
  if (!isPackageName(name)) {
    return { ok: false, invalidName: true, error: `"${name}" is not a package name (pkg or @scope/pkg)` };
  }
  const root = path.resolve(layout.pluginsDir);
  const dir = path.join(root, 'node_modules', name);
  if (!fs.existsSync(dir)) return { ok: false, missing: true, dir, error: `node_modules/${name} is not installed` };
  let pkg;
  try {
    pkg = readJson(path.join(dir, 'package.json'), fs, 'installed plugin package.json');
  } catch (e) {
    return { ok: false, invalidMetadata: true, dir, error: `node_modules/${name}/package.json is unreadable (${e && e.message})` };
  }
  if (!pkg || typeof pkg !== 'object') return { ok: false, invalidMetadata: true, dir, error: `node_modules/${name}/package.json is missing or invalid` };
  const cleanup = Boolean(pkg.memda && typeof pkg.memda === 'object' && pkg.memda.cleanup === true);
  // The entry is resolved even when this copy of the package no longer declares
  // cleanup: the manifest flag recorded at install time is what decides, and it
  // needs somewhere to point.
  const main = typeof pkg.main === 'string' && pkg.main.length > 0 ? pkg.main : 'index.js';
  const entry = path.resolve(dir, main);
  if (!entry.startsWith(`${dir}${path.sep}`)) {
    return { ok: false, escaped: true, dir, error: `node_modules/${name}/package.json points its entry outside its own package (${main})` };
  }
  if (!fs.existsSync(entry)) return { ok: false, missingEntry: true, dir, error: `node_modules/${name} has no entry file at ${main}` };
  return { ok: true, dir, entry, pkg, cleanup };
}

function cleanupFailureText(r) {
  const stderr = r && typeof r.stderr === 'string' ? r.stderr.trim() : '';
  if (stderr) return stderr.split('\n').filter(Boolean).pop().slice(0, 300);
  if (r && r.error) return String(r.error.message || r.error).slice(0, 300);
  return `the cleanup process exited with ${r ? r.status : 'no status'}`;
}

// Run `prepareRemoval` out of process, and only when the plugin declared it.
// Returns a decision record; never throws (the caller turns a refusal into an
// InstallError that names the next step).
function runPluginCleanup(deps, layout, entry) {
  const fs = deps.fs || nodeFs;
  // The manifest flag is the record of what the package declared when it was
  // installed. A record that carries it must produce a successful cleanup --
  // missing files included: with the files gone we cannot run the hook, so we
  // cannot assert that no service is left behind.
  const declared = entry.cleanupRequired === true;
  if (!entry.name) {
    return declared
      ? { ok: false, ran: false, error: 'the manifest records cleanupRequired but no package name to run it' }
      : { ok: true, ran: false, reason: 'no_name' };
  }
  const resolved = resolveInstalledPlugin(layout, entry.name, fs);
  if (!resolved.ok) {
    // An unjoinable name is refused whatever the record says: there is no safe
    // path to join, no package to ask, and (for a declared plugin) no way to
    // know a service is not still running.
    if (resolved.invalidName) return { ok: false, ran: false, error: resolved.error };
    // Declared at install time: the hook has to run before the files go, and
    // with the files gone it cannot -- so removal is refused rather than
    // assumed safe (nothing here can prove the service is stopped).
    if (declared) {
      return {
        ok: false,
        ran: false,
        error: `${resolved.error}; this plugin is recorded as requiring cleanup, so its removal hook has to run before its files go`,
      };
    }
    // Legacy/unrecorded record: unchanged behaviour. Nothing is known to be
    // running, so nothing is refused.
    return { ok: true, ran: false, reason: resolved.missing ? 'not_installed' : 'unusable_record' };
  }
  if (!declared && !resolved.cleanup) return { ok: true, ran: false, reason: 'no_cleanup_declared' };
  const payload = { dataDir: layout.dataDir, execPath: deps.execPath || process.execPath };
  const r = deps.run(payload.execPath, ['-e', CLEANUP_DRIVER, resolved.entry, JSON.stringify(payload)], {
    cwd: layout.pluginsDir,
    env: deps.env,
    timeout: CLEANUP_TIMEOUT_MS,
  });
  if (!r || r.status !== 0) return { ok: false, ran: true, error: cleanupFailureText(r) };
  let result = null;
  try {
    result = JSON.parse(String(r.stdout || '').trim());
  } catch {
    result = null; /* expected: exit 0 is the contract; an unparseable report is not a refusal */
  }
  // A hook may legitimately return nothing (undefined) or an unparseable report;
  // exit 0 is the contract. But an explicit `{ok:false}` is never "done".
  if (result && typeof result === 'object' && result.ok === false) {
    return {
      ok: false,
      ran: true,
      error: String(result.error || result.reason || 'the plugin reported that cleanup did not complete').slice(0, 300),
    };
  }
  return { ok: true, ran: true, result: result || { ok: true } };
}

function listPlugins(layout, fs = nodeFs) {
  return readManifest(layout, fs).plugins;
}

function formatPluginList(entries) {
  if (entries.length === 0) return 'No plugins installed.';
  return entries.map((e) => {
    const note = e.lastUpdateError ? `  (update failed; previous version still active: ${e.lastUpdateError})` : (e.error ? `  (${e.error})` : '');
    // An entry with no recorded tier predates the field and is the pinned default.
    const tier = e.status === 'installed' ? `  [trust: ${e.trust || DEFAULT_TRUST}]` : '';
    return `${e.status === 'installed' ? 'installed' : 'FAILED   '}  ${e.name || '?'}  ${e.spec}${tier}${note}`;
  }).join('\n');
}

// Doctor checks: installed/failed state from the manifest, then what the plugin host actually makes of
// them (`plugin-host/cli.js status`, with the same env the service gets). Read-only.
function pluginChecks(deps, layout) {
  const fs = deps.fs || nodeFs;
  const check = (level, message, hint) => ({ id: 'plugins', level, message, ...(hint ? { hint } : {}) });
  let manifest;
  try { manifest = readManifest(layout, fs); } catch (e) { return [check('warn', e.message)]; }
  if (manifest.plugins.length === 0) return [];
  const out = [];
  for (const e of manifest.plugins.filter((x) => x.status !== 'installed')) {
    out.push(check('warn', `plugin ${e.spec} failed to install: ${e.error || 'unknown error'}`, 'fix the spec or network, then run `create-memda update` (retries) or `create-memda plugin add <spec>`'));
  }
  for (const e of manifest.plugins.filter((x) => x.status === 'installed' && x.lastUpdateError)) {
    out.push(check('warn', `plugin ${e.name}: update failed; previous version still active (${e.lastUpdateError})`, 'fix the spec or network, then run `create-memda update` to retry'));
  }
  // The plugin host lives at packages/shared/plugin-host in a tools checkout and at
  // packages/shared/plugin-host in an installed (memda-oss) checkout. Probe both, tools first; a
  // silent return here (the old OSS-only path) meant a tools install never asked the host anything.
  const toolsCli = path.join(layout.source, 'shared', 'plugin-host', 'cli.js');
  const ossCli = path.join(layout.source, 'packages', 'shared', 'plugin-host', 'cli.js');
  const cli = fs.existsSync(toolsCli) ? toolsCli : (fs.existsSync(ossCli) ? ossCli : null);
  if (!cli) {
    out.push(check('warn', 'could not find the plugin host to ask what it loaded', `looked for ${toolsCli} and ${ossCli}`));
    return out;
  }
  const r = deps.run(deps.execPath || process.execPath, [cli, 'status'], {
    cwd: layout.source, env: { ...deps.env, ...pluginEnv(layout), MEMDA_PLUGINS: '', MEMDA_NO_PLUGINS: '' },
  });
  let status = null;
  try { status = JSON.parse(r.stdout); } catch { /* expected: reported below as an unreadable status */ }
  if (r.status !== 0 || !status || !Array.isArray(status.plugins)) {
    out.push(check('warn', 'could not read plugin status from the plugin host', `run: node ${cli} status`));
    return out;
  }
  for (const p of status.plugins) {
    // Show the recorded tier beside the host's own verdict, so `doctor` reports the same
    // promise `list` does. An entry with no field predates the trust tiers and is the pinned default.
    const entry = manifest.plugins.find((e) => e.name && (e.name === p.id || e.name === p.name));
    const tier = entry ? ` [trust: ${entry.trust || DEFAULT_TRUST}]` : '';
    out.push(p.status === 'active'
      ? check('ok', `plugin ${p.id}${p.version ? ` ${p.version}` : ''}: active${tier}`)
      // Actionable, not just diagnostic: a host that just received files or a
      // new build has to be restarted (and open pages reloaded) before it can
      // report the plugin differently, and a feature/API version the host does
      // not support is an upgrade decision, not a retry.
      : check(
        'warn',
        `plugin ${p.id}: ${p.status}${p.error ? ` (${p.error})` : ''}${tier}`,
        'restart the CTM service and reload open app pages so the plugin host picks up the installed files; ' +
          'if it still reports an unsupported feature or API version, that plugin needs a newer host (or a build for this one)',
      ));
  }
  const installed = manifest.plugins.filter((x) => x.status === 'installed').length;
  if (status.plugins.length < installed) {
    out.push(check('warn', `${installed} plugin package(s) installed but the plugin host saw only ${status.plugins.length}`, `check ${hostConfigPath(deps)}`));
  }
  return out;
}

module.exports = {
  InstallError, MANIFEST_SCHEMA,
  MANIFEST_NAME, CONFIG_NAME, pluginPaths, pluginEnv, normalizeSpec, readManifest, writeManifest, syncConfig,
  ensurePluginsPackage, inspect, installOne, addPlugins, updatePlugins, updateSummary,
  removePlugin, listPlugins, formatPluginList, pluginChecks,
  setEnabled, getSettings, setSettings, pluginHomeFor,
  resolveInstalledPlugin, runPluginCleanup, installedCleanupDeclared, isPackageName, CLEANUP_DRIVER,
  // The dev link/unlink escape hatch, and the config path/tier vocabulary the CLI uses.
  linkPlugin, unlinkPlugin, hostConfigPath, DEV_OVERRIDES_KEY, TRUST_TIERS, DEFAULT_TRUST,
  // The catalog reader — core's `catalog.json` plus the host config's
  // `pluginCatalogs`. Never throws; a source that cannot be read/fetched is a warn row.
  // The engine hands it the manifest reader, so catalog.js never requires this file.
  catalog: (deps, options) => require('./catalog').catalog(deps, { ...options, listInstalled: listPlugins }),
  // `plugin pack` — the installable-artifact rule, run before a tarball is
  // written. The engine hands it what this file owns (its error type, and the local-dependency rule
  // `add` refuses with too), so pack.js never requires this file — the same no-cycle shape as
  // `catalog` above.
  pack: (deps, options) => require('./pack').pack(deps, { ...options, InstallError, dependencyProblems }),
};

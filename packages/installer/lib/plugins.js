'use strict';

// The thin installer's plugin commands.
// The engine itself lives in CORE -- the engine that checks a plugin is the one the installed
// core will load it into -- so it is loaded from a COMPUTED path per call, out of the layout's core.
//
// Nothing here may be a STATIC require of anything outside `packages/installer/`: this package is standalone,
// and the tools -> OSS export rewrites a static `require('@memda/shared/plugin-install')` into
// `@memda/shared/plugin-install`, which does not resolve (tests/migrate-export-e2e.test.js).

const fs = require('node:fs');
const path = require('node:path');
const { InstallError } = require('./layout');

// Where a checkout keeps the engine: the tools tree, and the OSS (packaged) tree.
const ENGINE_IN_CORE = [['shared', 'plugin-install'], ['packages', 'shared', 'plugin-install']];
// Full `.js` paths, so the refusal below can name exactly what was looked for.
const engineCandidates = (source, file = 'index.js') => ENGINE_IN_CORE.map((segments) => path.join(source, ...segments, file));

// The engine for a core, or null when that core predates it. `require(candidate)` is a computed
// specifier: never rewritten by the export, never resolved through npm.
function resolveEngine(source) {
  // pack-closure: runtime-require (a file of the installed core, never a package member)
  if (source) for (const candidate of engineCandidates(source)) if (fs.existsSync(candidate)) return require(candidate);
  return null;
}

// The engine's CLI for a core, or null: the process a `plugin <verb>` command is run in (
// The ENGINE is the installed core's, so what checks a plugin is the host that loads it).
function resolveEngineCli(source) {
  if (source) for (const candidate of engineCandidates(source, 'cli.js')) if (fs.existsSync(candidate)) return candidate;
  return null;
}

// Installer/README.md: the one line the user must have read before a plugin's code may run.
const TRUST_WARNING = 'Plugins can run arbitrary code with your privileges: only install specs you trust.';

function engineMissingError(layout) {
  const source = (layout && layout.source) || '<source>';
  const [tools, oss] = engineCandidates(source);
  const error = new InstallError(`the installed core at ${source} has no plugin engine (looked for ${tools} and ${oss}); run create-memda update`);
  error.code = 'plugin_engine_missing';
  return error;
}

// Core has its own InstallError (it must not require `packages/installer/`); a refusal it throws is re-thrown
// as THIS installer's -- same message, same `code` -- because the CLI's top level turns a refusal it
// recognises by `instanceof` into exit 1.
const asInstallerError = (error) => {
  if (error instanceof InstallError || !error || error.name !== 'InstallError') throw error;
  return Object.assign(new InstallError(error.message), error);
};

// Run one command against the engine of the core ITS layout names.
function withEngine(layout, fn) {
  try {
    const engine = resolveEngine(layout && layout.source);
    if (!engine) throw engineMissingError(layout);
    return fn(engine);
  } catch (error) { throw asInstallerError(error); }
}

// The two variables the engine's own `pluginEnv` produces, copied: lib/service.js builds this env
// before anything is installed (there may be no core on disk yet), and it is two path joins.
function pluginEnv(layout) {
  const dir = layout.pluginsDir || path.join(layout.root, 'plugins');
  return { MEMDA_PLUGINS_CONFIG: path.join(dir, 'config.json'), MEMDA_PLUGINS_PATH: dir };
}

/**
 * Run one `plugin <sub> [args...]` command through the INSTALLED core's engine CLI (both
 * installers take the engine's whole verb set). One child process per command, exactly like the CTM
 * routes: the command's own arguments are the engine CLI's, and `--root <install root>` is how this
 * CLI tells it where `plugins/` (and so the host config the plugin host reads) lives.
 *
 * `add` prints the trust line FIRST (trust is explicit, and a plugin runs with the user's
 * privileges) and then passes `--yes`, so the acknowledgement the user just read is on the record.
 * Returns the child's exit code (0 ok, 1 refused/failed, 2 usage) for the caller to exit with.
 */
function runPluginCommand(deps, layout, { sub, args = [], json = false, yes = false, allowScripts = [] }) {
  const cli = resolveEngineCli(layout && layout.source);
  if (!cli) throw engineMissingError(layout);
  if (sub === 'add') deps.warn(TRUST_WARNING);
  const argv = [cli, sub, ...args, '--root', layout.root];
  if (json) argv.push('--json');
  if (yes || sub === 'add') argv.push('--yes');
  // `--yes` is the trust acknowledgement only; script approval travels as its own flag.
  for (const id of allowScripts) argv.push('--allow-scripts', id);
  // The child inherits the terminal (npm's own progress is the user's) and the caller's working
  // directory -- a relative `<spec>` is the USER's path, and the engine resolves it against the child's
  // cwd (index.js `addPlugins` defaults `cwd` to the process's) -- and the same env the service runs
  // with, so it edits the very config file the plugin host will read.
  const r = deps.runLive(deps.execPath || process.execPath, argv, { env: { ...deps.env, ...pluginEnv(layout) } });
  return r && Number.isInteger(r.status) ? r.status : 1;
}

// The engine's `formatPluginList`, moved verbatim: pure formatting of what `listPlugins` returned.
function formatPluginList(entries) {
  if (entries.length === 0) return 'No plugins installed.';
  return entries.map((e) => {
    const note = e.lastUpdateError ? `  (update failed; previous version still active: ${e.lastUpdateError})` : (e.error ? `  (${e.error})` : '');
    return `${e.status === 'installed' ? 'installed' : 'FAILED   '}  ${e.name || '?'}  ${e.spec}${note}`;
  }).join('\n');
}

// The lifecycle hands the engine `allowScripts: string[]` -- the plugin identities
// (`<name>@<version>`) whose npm install scripts may run. Defaulted here so the engine always
// receives an array; the engine ignores what it does not implement yet.
const withAllowScripts = (opts) => ({ ...opts, allowScripts: Array.isArray(opts && opts.allowScripts) ? opts.allowScripts : [] });

// A call the installer makes IN-PROCESS must write the same host config the INSTALLED service
// reads, so the engine gets what lib/service.js puts in the child process's env (`pluginEnv(layout)`).
// The caller's deps object is never mutated -- every wrapper works on a copy.
const withHostEnv = (deps, layout) => ({ ...deps, env: { ...deps.env, ...pluginEnv(layout) } });

module.exports = {
  InstallError, pluginEnv, formatPluginList, TRUST_WARNING, runPluginCommand, resolveEngineCli, withAllowScripts,
  addPlugins: (deps, opts) => withEngine(opts && opts.layout, (e) => e.addPlugins(withHostEnv(deps, opts.layout), withAllowScripts(opts))),
  updatePlugins: (deps, opts) => withEngine(opts && opts.layout, (e) => e.updatePlugins(withHostEnv(deps, opts.layout), withAllowScripts(opts))),
  removePlugin: (deps, opts) => withEngine(opts && opts.layout, (e) => e.removePlugin(withHostEnv(deps, opts.layout), opts)),
  // `list` reads the manifest (`layout`), never the host config, so it takes no deps/env.
  listPlugins: (layout, fsArg) => withEngine(layout, (e) => e.listPlugins(layout, fsArg)),
  // `doctor` reports, never throws: a core with no engine is one warn check with the same next step.
  pluginChecks: (deps, layout) => {
    const engine = resolveEngine(layout && layout.source);
    if (!engine) return [{ id: 'plugins', level: 'warn', message: engineMissingError(layout).message }];
    return withEngine(layout, (e) => e.pluginChecks(withHostEnv(deps, layout), layout));
  },
};

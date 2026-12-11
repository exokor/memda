'use strict';
// The host's STATIC before-edit (PreToolUse)
// contribution reader. A plugin declares `memda.hooks.preToolUse = { module, matcher }` in its
// package.json; core reads that declaration WITHOUT requiring the plugin's main module (the VS Code
// contribution-points model). The plugin set and order are exactly `loadPlugins`'s (dev
// overrides, then the config list, then MEMDA_PLUGINS, then in-tree `plugins/*`), deduplicated by
// resolved path, so the row CTM installs and the module the Dispatcher requires name the same copy.
//
// This module never throws: a broken config, a bad manifest, a non-object `memda.hooks` or a module
// that escapes its plugin directory all resolve to "no contribution" for that plugin (reported once
// via the host's diagnostics with the machine code `plugin_hook_invalid`).

const fs = require('node:fs');
const path = require('node:path');

const S = require('./index/state');
const ppluginError = require('./index/parts/01-plugin-error');
const runCredential = require('./index/parts/02-run-credential');
const { checkManifest, HOOK_EVENTS } = require('./manifest-check');

// This file is reached through the host entry only: index.js loads index/init/01.js, which requires
// this module and has already run the S.* glue (state, __require, resolveRepoRoot) by the time any
// caller invokes it. Reaching the host entry from here would close a require cycle
// (hook-contributions -> index -> index/init/01 -> hook-contributions) that both dependency-lint and
// the SCC ratchet refuse, so the readiness check below stands in for a standalone load instead.

/** The directory whose package.json describes the plugin entry `resolved` (the readPluginPackage walk). */
function packageDirOf(resolved) {
  const entryDir = path.dirname(resolved);
  for (let dir = entryDir; ;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return entryDir;
    dir = parent;
  }
}

/**
 * Every plugin entry path the host would load, in load order, deduplicated by resolved path. Mirrors
 * `loadPlugins` (02-run-credential.js) exactly but resolves nothing and activates nothing.
 */
function candidateResolutions({ env = process.env, home, configPath, repoRoot } = {}) {
  const out = [];
  const seen = new Set();
  const push = (resolved) => {
    if (resolved && !seen.has(resolved)) { seen.add(resolved); out.push(resolved); }
  };
  const configFile = configPath || ppluginError.defaultConfigPath({ env, home });
  for (const dir of Object.values(ppluginError.readDevOverrides({ env, home, configPath }))) {
    try {
      push(runCredential.resolvePluginSpec({ spec: dir, baseDir: path.dirname(configFile) }, { home, env }));
    } catch {
      /* expected: an override that does not resolve is reported by the load path, not fatal here */
    }
  }
  for (const entry of ppluginError.readConfiguredPlugins({ env, home, configPath })) {
    try {
      push(runCredential.resolvePluginSpec(entry, { home, env }));
    } catch {
      /* expected: a config entry that does not resolve contributes no hook */
    }
  }
  for (const dir of ppluginError.discoverInTreePlugins(repoRoot)) {
    try {
      // Resolved through the host's own resolver (the exact call `loadPlugins` makes), so this
      // reader names the copy the dispatcher must require and opens no second dynamic-require site.
      push(runCredential.resolvePluginSpec({ spec: dir, baseDir: dir }, { home, env }));
    } catch {
      /* expected: an in-tree dir that does not resolve contributes no hook */
    }
  }
  return out;
}

/** The absolute hook module path for `raw` inside `dir`, or null when it escapes the plugin dir. */
function resolveContainedModule(dir, raw) {
  if (typeof raw !== 'string' || !raw) return null;
  if (path.isAbsolute(raw)) return null;
  const abs = path.resolve(dir, raw);
  const rel = path.relative(dir, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

/**
 * The valid before-edit contributions of every configured plugin, in load order.
 *
 * @param {{ event?: string, env?: object, home?: string, configPath?: string, repoRoot?: string }} [opts]
 * @returns {Array<{ pluginId: string, dir: string, module: string, matcher: string }>}
 */
function listHookContributions({ event = 'preToolUse', env = process.env, home, configPath, repoRoot } = {}) {
  try {
    if (!HOOK_EVENTS.includes(event)) return [];
    // No host entry loaded (see the load contract above): there is no diagnostics seam to report
    // through and no resolver to name copies with, so a direct load contributes nothing.
    if (!S.state || typeof S.__require !== 'function' || typeof S.resolveRepoRoot !== 'function') return [];
    const out = [];
    for (const resolved of candidateResolutions({ env, home, configPath, repoRoot })) {
      let pkg;
      try {
        pkg = runCredential.readPluginPackage(resolved);
      } catch {
        continue; // expected: an unreadable package.json contributes no hook
      }
      const manifestCheck = checkManifest(pkg, {});
      if (!manifestCheck.ok) continue; // a manifest the host would refuse never contributes a hook
      const hooks = pkg && pkg.memda ? pkg.memda.hooks : undefined;
      const entry = hooks && typeof hooks === 'object' && !Array.isArray(hooks) ? hooks[event] : undefined;
      if (entry === undefined || entry === null) continue;
      const dir = packageDirOf(resolved);
      const pluginId = runCredential.predictedPluginId(resolved);
      const invalid = (message) => ppluginError.addDiagnostic('warn', `plugin "${pluginId}" (${dir}) memda.hooks.${event}: ${message}`, {
        code: 'plugin_hook_invalid', pluginId, dir,
      });
      if (typeof entry !== 'object' || Array.isArray(entry)) { invalid('must be an object { module, matcher }'); continue; }
      if (typeof entry.module !== 'string' || !entry.module.trim()) { invalid('module must be a non-empty string'); continue; }
      if (typeof entry.matcher !== 'string' || !entry.matcher.trim()) { invalid('matcher must be a non-empty string'); continue; }
      const modulePath = resolveContainedModule(dir, entry.module);
      if (!modulePath) { invalid(`module ${JSON.stringify(entry.module)} escapes the plugin directory`); continue; }
      out.push({ pluginId, dir, module: modulePath, matcher: entry.matcher });
    }
    return out;
  } catch {
    return []; // expected: a broken config yields no contributions rather than a blocked tool call
  }
}

module.exports = { listHookContributions };

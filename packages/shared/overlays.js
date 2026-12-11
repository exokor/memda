'use strict';

// The ONE reader for
// layered overlay data. Overlays are configuration stacked over the core default:
//
//     core default  <  personal  <  company  <  env
//
// The two file layers live under the plugin host's config directory, as
// `<config dir>/overlays/<layer>/<name>.json`, where `<config dir>` is the directory holding the
// host's config file — `MEMDA_PLUGINS_CONFIG` when set, else `~/.memda/config.json` — i.e. the
// same rule packages/shared/plugin-host/index.js `defaultConfigPath()` applies (which is
// the definition of the default). That rule is restated here on purpose: this module is loaded
// by core readers in processes that never load a plugin, and requiring the plugin host would
// register its process-wide `globalThis[Symbol.for('memda.plugin-host')]` seam (and with it the
// host's `ensureLoaded()` path) in those processes.
//
// An overlay is NEVER read from a file beside core source. The owner build's files
// become profile data: `tooling/profiles/apply.js` symlinks
// `<config dir>/overlays/<layer>` at the profile's own overlay directory, so moving or renaming
// an overlay is a data change, not a source edit.
//
// Merge semantics: a shallow assign in layer order, so a later (more managed) layer wins on a
// shared key. Values are replaced, never concatenated — an array in the company layer replaces
// the personal layer's array outright. With no layer file present the result is `{}`.
// A file that is present but unreadable or not valid JSON throws, naming the file: silently
// falling back to the core default would hide a broken overlay.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** The layers, lowest precedence first (the more managed level wins). */
const OVERLAY_LAYERS = Object.freeze(['personal', 'company']);

// An overlay name is a bare file stem: no directory separators, no traversal, no extension.
const OVERLAY_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

/** The directory `readOverlay` looks for `overlays/<layer>/` under (plugin-host's rule). */
function defaultOverlayConfigDir({ env = process.env } = {}) {
  if (env.MEMDA_PLUGINS_CONFIG) return path.dirname(path.resolve(env.MEMDA_PLUGINS_CONFIG));
  // `env.HOME` before `os.homedir()`: with the process env (the only real caller shape) they are
  // the same value, and honoring the passed env keeps a reader testable by env alone.
  return path.join(env.HOME || os.homedir(), '.memda');
}

/** Absolute `<config dir>/overlays/<layer>/<name>.json`. */
function overlayLayerFile(name, layer, configDir) {
  return path.join(configDir, 'overlays', layer, `${name}.json`);
}

// The parsed object of one layer file, or null when the file is not there at all.
function readLayerFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null; // that layer has no such overlay
    throw new Error(`overlay ${file}: cannot be read (${error && error.message})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`overlay ${file}: invalid JSON (${error && error.message})`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`overlay ${file}: must be a JSON object`);
  }
  return parsed;
}

/**
 * Read overlay `name` (a bare stem such as `'feature-defaults'`) with the layers merged lowest
 * first: `personal`, then `company`, each `<configDir>/overlays/<layer>/<name>.json`.
 *
 * Returns a frozen object — `{}` when no layer has the file. `configDir` defaults to the
 * directory of the host config file (`MEMDA_PLUGINS_CONFIG`, else `~/.memda`); `env` is the
 * environment that default is resolved from. An overlay file that is present but invalid throws.
 */
function readOverlay(name, { env = process.env, configDir } = {}) {
  if (typeof name !== 'string' || !OVERLAY_NAME_RE.test(name)) {
    throw new TypeError(`readOverlay: invalid overlay name ${JSON.stringify(name)} (want a bare file stem, e.g. "feature-defaults")`);
  }
  const dir = path.resolve(configDir || defaultOverlayConfigDir({ env }));
  let merged = {};
  for (const layer of OVERLAY_LAYERS) {
    const parsed = readLayerFile(overlayLayerFile(name, layer, dir));
    if (parsed) merged = { ...merged, ...parsed };
  }
  return Object.freeze(merged);
}

module.exports = { readOverlay, OVERLAY_LAYERS, defaultOverlayConfigDir };

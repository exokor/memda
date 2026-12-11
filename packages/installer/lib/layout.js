'use strict';

// Where a create-memda install lives, and the marker that proves we created it.
//
//   <root>/                 default ~/<current brand home dir>  (arg, --dir or MEMDA_INSTALL_DIR)
//     .create-memda.json    marker: everything the installer put here, and how
//     source/               the repo checkout (git clone, tarball or local copy); `npm ci` ran here
//     plugins/              private plugins (npm project + manifest + plugin-host config), kept across `update`
//     data/                 CTM_DATA_DIR == MEMDA_DATA_DIR (override: --data-dir / MEMDA_INSTALL_DATA_DIR)
//     bin/gws               gws account-routing wrapper + bin/gws.state-dir sidecar, written by Memda at boot
//     gws/                  gws account map, setup-path hint and token cache (the wrapper reads them via the sidecar)
//     logs/  run/           service log and pid file
//
// The default root is the current brand's home directory itself (~/.memda in tools, ~/.memda
// after the export), with the data at <root>/data -- where CTM and Memda already look when nothing
// is configured. An install that names a different brand's home (the previous installer's location,
// still listed by homeDirCandidates) is refused below.

const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CURRENT, homeDirCandidates } = require('./brand');

const MARKER_NAME = '.create-memda.json';
const MARKER_SCHEMA = 1;
const DEFAULT_PORT = 3456;
const MIN_NODE = '24.22.0';

class InstallError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InstallError';
  }
}

function expandHome(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Pure resolution of every path the installer uses. `flags` comes from parseArgs.
function resolveLayout({ flags = {}, env = process.env, home = os.homedir(), cwd = process.cwd() } = {}) {
  const rawRoot = flags.dir || env.MEMDA_INSTALL_DIR || path.join(home, CURRENT.homeDirName);
  const root = path.resolve(cwd, expandHome(rawRoot, home));
  const rawData = flags.dataDir || env.MEMDA_INSTALL_DATA_DIR;
  const dataDir = rawData ? path.resolve(cwd, expandHome(rawData, home)) : path.join(root, 'data');
  const homeDirs = homeDirCandidates(home);
  const layout = {
    root,
    home,
    source: path.join(root, 'source'),
    pluginsDir: path.join(root, 'plugins'),
    dataDir,
    dataIsDefault: !rawData,
    logsDir: path.join(root, 'logs'),
    runDir: path.join(root, 'run'),
    marker: path.join(root, MARKER_NAME),
    pidFile: path.join(root, 'run', 'ctm.pid'),
    logFile: path.join(root, 'logs', 'ctm.log'),
    homeDirs,
  };
  return layout;
}

// Refuse layouts that would put this install on top of an existing install in ANY home directory the
// brand has used -- the current one and the legacy one.
//
// This makes the current brand's home directory the DEFAULT root, so equality with it is not a
// refusal any more (that is simply "installed where the app looks"). Everything inside a home dir,
// and the other brand's home dir, is still refused.
function assertSafeLayout(layout, flags = {}) {
  const own = path.join(layout.home, CURRENT.homeDirName);
  for (const homeDir of layout.homeDirs) {
    if (layout.root !== own && isInside(homeDir, layout.root)) {
      throw new InstallError(`refusing to install inside ${homeDir} (the previous installer's location); choose another directory`);
    }
    // The default data dir is <root>/data, which is inside the brand home by construction; only an
    // EXPLICIT --data-dir under a home directory is the sharing this guards against.
    if (!flags.allowPrimaryData && !layout.dataIsDefault && isInside(homeDir, layout.dataDir)) {
      throw new InstallError(`refusing to use ${layout.dataDir}: it is inside ${homeDir}, which may hold an existing install's data. Pass --allow-primary-data only if you really mean to share it`);
    }
  }
  if (layout.root === path.parse(layout.root).root || layout.root === layout.home) {
    throw new InstallError(`refusing to install into ${layout.root}; choose a dedicated directory`);
  }
}

function readMarker(layout, fs = nodeFs) {
  let text;
  try { text = fs.readFileSync(layout.marker, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  let data;
  try { data = JSON.parse(text); } catch { throw new InstallError(`${layout.marker} is not valid JSON; remove it only if you know this directory is not an install`); }
  if (!data || data.schema !== MARKER_SCHEMA || data.tool !== 'create-memda') {
    throw new InstallError(`${layout.marker} was not written by this installer`);
  }
  return data;
}

// For every command except `install`: the data dir recorded in the marker is authoritative. An explicit
// --data-dir / MEMDA_INSTALL_DATA_DIR that names a different directory is an error, never a silent switch.
function _realOrResolved(dir, fs) {
  try { return fs.realpathSync(dir); } catch { /* expected: the dir may not exist yet; compare lexically */ return path.resolve(dir); }
}

function adoptMarkerDataDir(layout, fs = nodeFs) {
  const marker = readMarker(layout, fs);
  if (!marker || !marker.dataDir) return layout;
  const recorded = path.resolve(marker.dataDir);
  if (!layout.dataIsDefault && _realOrResolved(layout.dataDir, fs) !== _realOrResolved(recorded, fs)) {
    throw new InstallError(`this install uses data dir ${recorded} (recorded in ${layout.marker}), but ${layout.dataDir} was requested via --data-dir/MEMDA_INSTALL_DATA_DIR; drop the option or pass the recorded directory`);
  }
  return { ...layout, dataDir: recorded, dataIsDefault: false };
}

// Atomic: a temp file plus a rename, so a reader never sees half a marker (and `update`'s activation
// can undo itself knowing the old marker was never replaced). A failed write leaves no temp file.
function writeMarker(layout, marker, fs = nodeFs) {
  fs.mkdirSync(layout.root, { recursive: true });
  const tmp = `${layout.marker}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ schema: MARKER_SCHEMA, tool: 'create-memda', ...marker }, null, 2)}\n`);
    fs.renameSync(tmp, layout.marker);
  } finally {
    fs.rmSync(tmp, { force: true }); // already renamed away on success
  }
}

// 'absent' | 'empty' | 'installer' | 'foreign'
function classifyRoot(layout, fs = nodeFs) {
  let entries;
  try { entries = fs.readdirSync(layout.root); } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return e.code === 'ENOENT' ? 'absent' : 'foreign';
    throw e;
  }
  if (entries.includes(MARKER_NAME)) return 'installer';
  return entries.length === 0 ? 'empty' : 'foreign';
}

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
}

module.exports = {
  MARKER_NAME, MARKER_SCHEMA, DEFAULT_PORT, MIN_NODE, InstallError,
  resolveLayout, assertSafeLayout, readMarker, adoptMarkerDataDir, writeMarker, classifyRoot, compareVersions, isInside,
};

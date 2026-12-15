'use strict';

// install / update / uninstall. Each only ever touches paths recorded in the install marker.

const nodeFs = require('node:fs');
const path = require('node:path');
const {
  InstallError, DEFAULT_PORT, MIN_NODE, assertSafeLayout, classifyRoot, readMarker, writeMarker, compareVersions,
} = require('./layout');
const { acquireSource, copyLocalCheckout } = require('./source');
const { resolveIdentity } = require('./release-identity');
const { runDoctor, doctorFailed, formatDoctor } = require('./doctor');
const { getStatus } = require('./service');
const { addPlugins, updatePlugins, pluginEnv } = require('./plugins');
const { findMcpRegistrations, formatMcpNotice } = require('./mcp-registrations');

// The Node that builds node_modules (and so fixes its native-module ABI) is the one running the
// installer: npm runs with that Node's directory first on PATH, the same PATH `start` gives the service.
// The marker records it so `start` can launch CTM with a Node the native modules were built for.
function nodeRecord(deps) {
  return { nodePath: deps.execPath, nodeAbi: deps.nodeAbi };
}

function npmCi(deps, dir) {
  // One `npm ci` at the repo root; npm workspaces install every package from the single lockfile.
  const env = { ...deps.env, PATH: `${path.dirname(deps.execPath)}${path.delimiter}${(deps.env && deps.env.PATH) || '/usr/bin:/bin'}` };
  const r = deps.runLive('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir, env });
  if (r.status !== 0) throw new InstallError(`npm ci failed in ${dir}`);
}

function readSourceMinNode(fs, dir) {
  try {
    const m = /(\d+\.\d+\.\d+)/.exec(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).engines.node);
    return m ? m[1] : MIN_NODE;
  } catch { return MIN_NODE; }
}

async function install(deps, { layout, flags, repoUrl }) {
  const fs = deps.fs || nodeFs;
  assertSafeLayout(layout, flags);
  const state = classifyRoot(layout, fs);
  if (state === 'installer') throw new InstallError(`${layout.root} already holds an install; use \`create-memda update\` (or uninstall first)`);
  if (state === 'foreign') throw new InstallError(`${layout.root} exists and is not empty and was not created by this installer; refusing to install over it. Choose another directory.`);
  const port = flags.port || DEFAULT_PORT;
  // The release this install targets, resolved BEFORE any probe: an unbaked checkout with no complete
  // explicit identity refuses here, naming the flags (nothing has been written, nothing was fetched).
  // `--source` is a local checkout and needs no identity.
  const identity = flags.source ? null : resolveIdentity({ flags, env: deps.env, fs });
  const checks = await runDoctor(deps, {
    layout, port, repoUrl: repoUrl || (identity && identity.repoUrl) || '', hasLocalSource: Boolean(flags.source), identity,
  });
  deps.log(formatDoctor(checks));
  if (doctorFailed(checks)) throw new InstallError('environment checks failed (see above); nothing was installed');

  const createdRoot = state === 'absent';
  const base = { port, dataDir: layout.dataDir, installedAt: new Date(deps.now()).toISOString(), status: 'installing' };
  try {
    fs.mkdirSync(layout.root, { recursive: true });
    writeMarker(layout, base, fs);
    const src = await acquireSource(deps, { flags, env: deps.env, destDir: layout.source, identity });
    npmCi(deps, layout.source);
    writeMarker(layout, { ...base, ...src, ...nodeRecord(deps), status: 'installed' }, fs);
  } catch (e) {
    // Roll back only what this run created.
    fs.rmSync(layout.source, { recursive: true, force: true });
    fs.rmSync(layout.marker, { force: true });
    if (createdRoot) fs.rmSync(layout.root, { recursive: true, force: true });
    throw e;
  }
  // Plugins come after the core is safely installed and never fail it: a bad spec is warned about
  // here, recorded in plugins/memda-plugins.json, retried by `update`, and shown by `doctor`.
  // This IN-PROCESS call states the install's own host env (`pluginEnv(layout)`, the same env
  // lib/service.js gives the service) so the engine writes exactly the file the installed host reads;
  // lib/plugins.js's wrappers add it too, for every other in-process caller.
  let plugins = [];
  if (flags.plugins && flags.plugins.length) {
    try { plugins = addPlugins({ ...deps, env: { ...deps.env, ...pluginEnv(layout) } }, { layout, specs: flags.plugins, allowScripts: flags.allowScripts || [] }); } catch (e) {
      (deps.warn || deps.log)(`warning: plugins were not installed: ${e && e.message}`);
    }
  }
  return { root: layout.root, source: layout.source, dataDir: layout.dataDir, port, plugins };
}

function requireInstall(layout, fs) {
  const marker = readMarker(layout, fs);
  if (!marker || marker.status !== 'installed') throw new InstallError(`no install found at ${layout.root} (run \`create-memda install\`)`);
  return marker;
}

// The setup page writes user settings to <source>/.env and the running instance records its MCP endpoint in
// packages/agent/.mcp-endpoint.json; neither is part of any export, so the swap would drop them. Carry a
// regular file over (never follow a symlink), keeping its mode.
const CARRIED_FILES = ['.env', path.join('packages', 'agent', '.mcp-endpoint.json')];
function carryOverEnv(fs, from, to, warn = () => {}, rel = '.env') {
  const src = path.join(from, rel);
  const dest = path.join(to, rel);
  let st;
  try { st = fs.lstatSync(src); } catch (e) { if (e && e.code === 'ENOENT') return; throw e; }
  if (st.isSymbolicLink()) {
    warn(`warning: ${src} is a symlink, so it was not carried over to the updated source; re-create it (or its target's settings) in ${to}`);
    return;
  }
  if (!st.isFile() || fs.existsSync(dest)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, st.mode & 0o777);
}

// Build the new tree under <source>.new -- both the git and the tarball path, with the same
// verification an install uses. Nothing here touches the live tree: a failure deletes .new and
// leaves the old source, its node_modules and the old marker exactly as they were.
async function stageUpdate(deps, { layout, flags, marker }) {
  const fs = deps.fs || nodeFs;
  const staged = `${layout.source}.new`;
  fs.rmSync(staged, { recursive: true, force: true });
  try {
    let identity = null;
    if (marker.method === 'local') {
      copyLocalCheckout(flags.source || marker.localPath, staged, { run: deps.run, fs });
      npmCi(deps, staged);
    } else {
      // The target identity: the NEW installer's baked one, or a complete explicit one (--ref/--commit,
      // and --sha256 for the tarball path). Resolved here, before anything is written.
      const declared = resolveIdentity({ flags, env: deps.env, fs });
      identity = { ...declared, repoUrl: declared.repoUrl || marker.repoUrl };
      if (marker.method === 'git' && String(deps.run('git', ['-C', layout.source, 'status', '--porcelain']).stdout).trim()) {
        throw new InstallError(`${layout.source} has local changes; commit or discard them before updating`);
      }
      await acquireSource(deps, { flags, env: deps.env, destDir: staged, identity });
      npmCi(deps, staged);
    }
    for (const rel of CARRIED_FILES) carryOverEnv(fs, layout.source, staged, deps.warn || deps.log, rel);
    return { staged, identity };
  } catch (e) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw e;
  }
}

// The staged swap. Each step undoes only itself:
//   1. source -> .old                       (nothing has been lost yet, so nothing to undo)
//   2. .new   -> source                     (failure: .old -> source back)
//   3. writeMarker, recording the new identity
//                                           (failure: the new tree goes, .old -> source; the old
//                                            marker was never replaced, writeMarker being atomic)
//   4. delete .old                          (failure: a warning -- the new install keeps working)
//   5. updatePlugins                        (warning-only, as before)
function activateUpdate(deps, { layout, marker, identity, staged }) {
  const fs = deps.fs || nodeFs;
  const warn = deps.warn || deps.log;
  const old = `${layout.source}.old`;
  // A leftover .old is removed only while the live tree exists: if source/ is missing, .old may be the
  // only copy of the install (an interrupted earlier swap), so refuse instead of deleting it.
  if (!fs.existsSync(layout.source)) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw new InstallError(`${layout.source} is missing${fs.existsSync(old) ? ` and ${old} exists (an interrupted update); move it back to ${layout.source}` : ''}, so the update was not applied`);
  }
  fs.rmSync(old, { recursive: true, force: true });
  try {
    fs.renameSync(layout.source, old); // (1)
  } catch (e) {
    // The live tree is still where it was, so the staged copy is all there is to undo.
    fs.rmSync(staged, { recursive: true, force: true });
    throw e;
  }
  try {
    fs.renameSync(staged, layout.source); // (2)
  } catch (e) {
    fs.renameSync(old, layout.source);
    fs.rmSync(staged, { recursive: true, force: true });
    throw e;
  }
  let next = { ...marker, ...nodeRecord(deps), updatedAt: new Date(deps.now()).toISOString() };
  if (identity) next = { ...next, ref: identity.tag, commit: identity.commit, tarballSha256: identity.tarballSha256, repoUrl: identity.repoUrl };
  try {
    writeMarker(layout, next, fs); // (3)
  } catch (e) {
    // Undo with renames only (atomic), never a delete before the old tree is back in place: the new
    // tree moves aside to .new, the old tree returns, and only then is the new tree removed.
    fs.renameSync(layout.source, staged);
    fs.renameSync(old, layout.source);
    try { fs.rmSync(staged, { recursive: true, force: true }); } catch (cleanup) {
      warn(`warning: could not remove ${staged} (${(cleanup && cleanup.message) || cleanup}); delete it yourself`);
    }
    throw e;
  }
  try {
    fs.rmSync(old, { recursive: true, force: true }); // (4)
  } catch (e) {
    warn(`warning: could not remove the previous source at ${old} (${(e && e.message) || e}); the updated install works, and you can delete that directory yourself`);
  }
  return next;
}

// Refuse to stage an update over a checkout whose launchd job is still LOADED. The swap
// renames `source/` aside, so a still-loaded job would be restarted by launchd from a path that no
// longer exists (or from `.old`), and the update would race its own service. This reads the service
// manifest the kit left beside its own state (`serviceUnit.manifestPath`), so it guards exactly the
// job whose `checkout` IS this layout's source -- an install's manifest, not some other checkout's.
// Only darwin has launchd; linux/win32 keep today's behaviour (their unit is disabled by the stop).
function assertLaunchdJobQuiesced(deps, layout) {
  if ((deps.platform || process.platform) !== 'darwin') return;
  const fs = deps.fs || nodeFs;
  const home = deps.home || require('node:os').homedir();
  const serviceUnit = require('./service-unit');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(serviceUnit.manifestPath(home), 'utf8'));
  } catch {
    return; // no service manifest (or an unreadable one): this checkout has no installed launchd job
  }
  if (!manifest || !manifest.checkout || !manifest.serviceName) return;
  if (path.resolve(manifest.checkout) !== path.resolve(layout.source)) return;
  if (typeof deps.run !== 'function') return;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const svc = `gui/${uid}/${manifest.serviceName}`;
  const printed = deps.run('launchctl', ['print', svc]);
  if (printed && printed.status === 0) {
    throw new InstallError(`the launchd job ${svc} is still loaded for ${layout.source}; stop it first: \`create-memda stop --dir ${layout.root}\`, \`create-memda service --checkout ${layout.source} --uninstall\` (or \`launchctl bootout ${svc}\`)`);
  }
}

async function update(deps, { layout, flags }) {
  const fs = deps.fs || nodeFs;
  const marker = requireInstall(layout, fs);
  if ((await getStatus(deps, layout, marker)).running) throw new InstallError('stop the service first (`create-memda stop`), then update');
  assertLaunchdJobQuiesced(deps, layout);
  const { staged, identity } = await stageUpdate(deps, { layout, flags, marker });
  activateUpdate(deps, { layout, marker, identity, staged });
  // source/ was replaced; plugins/ was not touched. Re-run npm against the recorded specs; a failure
  // here only warns (the core update already succeeded).
  let plugins = [];
  try { plugins = updatePlugins({ ...deps, env: { ...deps.env, ...pluginEnv(layout) } }, { layout, allowScripts: flags.allowScripts || [] }); } catch (e) {
    (deps.warn || deps.log)(`warning: plugins were not updated: ${e && e.message}`);
  }
  return { root: layout.root, plugins };
}

// The install's own gws routing: <root>/bin (the `gws` wrapper plus its gws.state-dir sidecar) and <root>/gws
// (account map, setup-path hint, token cache). Everything is inside the install root; nothing outside it, and
// never the primary's ~/.memda, is touched. A `gws` that lacks Memda's marker is not ours and is left in place.
const GWS_WRAPPER_MARKER = 'Generic gws account router';
function removeGwsRouting(fs, layout) {
  const binDir = path.join(layout.root, 'bin');
  const wrapper = path.join(binDir, 'gws');
  try {
    if (String(fs.readFileSync(wrapper, 'utf8')).includes(GWS_WRAPPER_MARKER)) {
      fs.rmSync(wrapper, { force: true });
      fs.rmSync(path.join(binDir, 'gws.state-dir'), { force: true });
    }
  } catch { /* expected: no wrapper was ever installed (or it is unreadable) — nothing to remove */ }
  try { fs.rmdirSync(binDir); } catch { /* expected: bin/ is already gone or still holds files that are not ours */ }
  fs.rmSync(path.join(layout.root, 'gws'), { recursive: true, force: true });
}

// Removes source/, plugins/, logs/, run/, the gws routing (bin/, gws/) and the marker. Data is kept unless purgeData is set and confirmed.
async function uninstall(deps, { layout, flags }) {
  const fs = deps.fs || nodeFs;
  assertSafeLayout(layout, { allowPrimaryData: true });
  const marker = readMarker(layout, fs);
  if (!marker) throw new InstallError(`no install found at ${layout.root}; nothing to remove`);
  if ((await getStatus(deps, layout, marker)).running) throw new InstallError('stop the service first (`create-memda stop`), then uninstall');
  // A launchd job installed for this install runs files uninstall deletes (source/, and logs/ when the root is
  // the home dir): remove the service first, with the command that restores exactly what it replaced.
  if (require('./install-service').installedJobFor(deps, layout)) {
    throw new InstallError(`a service is installed for ${layout.source}; remove it first: \`create-memda service --checkout ${layout.source} --uninstall\``);
  }
  const dataDir = marker.dataDir || layout.dataDir;
  const purge = Boolean(flags.purgeData);
  const lines = [`This will remove the install at ${layout.root}:`,
    `  - ${layout.source}`, `  - ${layout.pluginsDir}`, `  - ${layout.logsDir}`, `  - ${layout.runDir}`, `  - ${path.join(layout.root, 'bin')} and ${path.join(layout.root, 'gws')} (gws routing wrapper and state, if installed)`, `  - ${layout.marker}`,
    purge ? `  - ALL DATA in ${dataDir} (databases, sessions)` : `  Data in ${dataDir} is kept (add --purge-data to delete it).`,
    '  Detached session-host processes (if any) are not killed; an idle one exits by itself after about 5 minutes.'];
  deps.log(lines.join('\n'));
  if (!flags.yes && !(await deps.confirm('Continue?'))) return { removed: false };
  if (purge && !flags.yes && !(await deps.confirm(`Really delete ${dataDir}? This cannot be undone.`))) return { removed: false };
  // Read-only, and BEFORE source/ goes away so a symlinked bridge path can still be resolved.
  const mcpFiles = findMcpRegistrations({ fs, layout, home: deps.home || require('node:os').homedir() });
  for (const p of [layout.source, layout.pluginsDir, layout.logsDir, layout.runDir]) fs.rmSync(p, { recursive: true, force: true });
  removeGwsRouting(fs, layout);
  fs.rmSync(layout.marker, { force: true });
  if (purge) fs.rmSync(dataDir, { recursive: true, force: true });
  try { fs.rmdirSync(layout.root); } catch { /* expected: root still holds the kept data dir (or user files) */ }
  if (mcpFiles.length) deps.log(formatMcpNotice(mcpFiles));
  return { removed: true, dataKept: !purge, dataDir, mcpRegistrations: mcpFiles };
}

module.exports = { install, update, uninstall, requireInstall, readSourceMinNode, compareVersions, stageUpdate, activateUpdate };

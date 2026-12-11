'use strict';

// `create-memda doctor`: read-only environment checks. Every probe goes through `deps` so tests can
// fake the machine; nothing here writes anything.

const nodeFs = require('node:fs');
const path = require('node:path');
const nodeOs = require('node:os');
const { MIN_NODE, compareVersions } = require('./layout');
const { isBaked, identitySummary } = require('./release-identity');
const { pluginChecks } = require('./plugins');
// The win32 checks call the verified-root pair, and branch on the INJECTED platform through
// the seam's own predicate (never a `process.platform === 'win32'` comparison here).
const { isWindows, ensurePrivateRoot, verifyRoot } = require('../../shared/platform/secure-fs.js');
const fsPath = require('../../shared/platform/fs-path.js');
// The hard-link probe goes through the seam's own file-link primitive — win32: a
// hard link, and a copy only when the volume refuses one, which is exactly what the probe reports.
const { linkFile } = require('../../shared/platform/links.js');

const MIN_FREE_BYTES = 1 * 1024 ** 3;   // below this: fail
const WARN_FREE_BYTES = 4 * 1024 ** 3;  // below this: warn (node_modules + native builds)

function check(id, level, message, hint) {
  return { id, level, message, ...(hint ? { hint } : {}) };
}

function nearestExisting(p, fs) {
  let cur = p;
  for (;;) {
    if (fs.existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

// The five listeners of one instance: CTM, Memda, OAuth proxy, native mTLS, MCP gateway.
function instancePorts(port) {
  return [port, port + 1, port + 2, port + 3, port + 4];
}

// --- the four win32 checks ------------------------------------------------
//
// Each is one function returning `{ id, ok, detail }`, and every OS probe is injected (`release`,
// `env`, `hardLinkSelfTest`, `roots`): a Linux test can drive the whole Windows path with no Windows
// machine and no real ACL. `runDoctor` maps each into its own `{ id, level, message }` result.
const MIN_WINDOWS_BUILD = 17763;
const WINDOWS_BIND_NOTE = 'CTM binds 127.0.0.1 by default; turn on LAN access in Setup and allow node.exe through Windows Defender Firewall (private networks) first';

function windowsBuildCheck({ release, minBuild = MIN_WINDOWS_BUILD }) {
  const parts = String(release || '').split('.');
  const build = Number.parseInt(parts[2] || '', 10);
  const ok = Number.isInteger(build) && build >= minBuild;
  return {
    id: 'windows-build',
    ok,
    detail: ok
      ? `Windows ${release} (build ${build} >= ${minBuild})`
      : `Windows build ${release || 'unknown'} is older than the required ${minBuild} (Windows 10 1809)`,
  };
}

// A data directory under OneDrive is synced by a service that rewrites ACLs and takes exclusive locks,
// which is exactly what the private root (and sqlite's WAL) must not have.
function windowsOneDriveCheck({ env = {}, dataDir = '' }) {
  const roots = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'].map((key) => env[key]).filter(Boolean);
  const offender = roots.find((root) => fsPath.isUnder(String(dataDir), String(root), fsPath.WIN32));
  return {
    id: 'windows-onedrive',
    ok: !offender,
    detail: offender
      ? `the data directory ${dataDir} is under ${offender}; move it off OneDrive (its sync service breaks the private root and WAL)`
      : `the data directory ${dataDir} is not under OneDrive`,
  };
}

// The hard-link self-test: transcripts are archived by hard link, so the data directory's
// volume must support them. The probe is injected; the default writes one file in the data directory.
function windowsHardLinkCheck({ dataDir, hardLinkSelfTest }) {
  let result;
  try {
    result = hardLinkSelfTest(dataDir, nodeFs);
  } catch (error) {
    result = { ok: false, detail: `hard-link self-test threw: ${error && error.message}` };
  }
  return {
    id: 'windows-hardlink',
    ok: Boolean(result && result.ok),
    detail: (result && result.detail) || `${dataDir} does not support hard links`,
  };
}

function hardLinkSelfTest(dir, fs = nodeFs) {
  const stamp = `${process.pid}-${Date.now()}`;
  const first = path.join(dir, `.memda-hardlink-${stamp}`);
  const second = `${first}.link`;
  try {
    fs.writeFileSync(first, 'memda');
    const kind = linkFile(first, second, { platform: 'win32', fs });
    const nlink = fs.statSync(first).nlink;
    const ok = kind === 'hardlink' && nlink >= 2;
    return { ok, detail: ok ? `${dir} supports hard links` : `${dir} cannot hard-link a file (${kind}, nlink ${nlink}); transcripts are archived by hard link on Windows` };
  } catch (error) {
    return { ok: false, detail: `hard links are not supported in ${dir}: ${error && error.message}` };
  } finally {
    for (const file of [first, second]) {
      try { fs.rmSync(file, { force: true }); } catch { /* expected: a failed self-test may have left neither file */ }
    }
  }
}

// Both roots, through the verified-root pair: the data root is made owner-only (as the first boot statement
// does) and then verified as private, and the profile root is verified. A rejection names the
// offending SID in `error.detail` (secure-fs) and the check reports it.
async function windowsRootsCheck({ platform, dataRoot, home, run, fs = nodeFs, env = process.env }) {
  try {
    await ensurePrivateRoot(dataRoot, { platform, run, fs, env });
    await verifyRoot(dataRoot, 'private', { platform, run, fs, env });
    await verifyRoot(home, 'profile', { platform, run, fs, env });
    return { id: 'windows-roots', ok: true, detail: `roots verified: ${dataRoot} (private), ${home} (profile). ${WINDOWS_BIND_NOTE}` };
  } catch (error) {
    return { id: 'windows-roots', ok: false, detail: `${(error && error.message) || error}. ${WINDOWS_BIND_NOTE}` };
  }
}

function windowsChecks(deps, { layout, identity }) {
  const env = deps.env || process.env;
  const home = deps.home || nodeOs.homedir();
  return [
    windowsBuildCheck({ release: deps.release === undefined ? nodeOs.release() : deps.release }),
    windowsOneDriveCheck({ env, dataDir: layout.dataDir || layout.root }),
    windowsHardLinkCheck({ dataDir: layout.dataDir || layout.root, hardLinkSelfTest: deps.hardLinkSelfTest || hardLinkSelfTest }),
    windowsRootsCheck({
      platform: 'win32',
      dataRoot: layout.dataDir || layout.root,
      home: (identity && identity.home) || home,
      run: deps.runAsync,
      fs: deps.fs || nodeFs,
      env,
    }),
  ];
}

// The win32 checks resolve asynchronously (the ACL probe is a child process), so the doctor awaits
// them and flattens { id, ok, detail } into its own result shape.
async function win32Results(deps, context) {
  const checks = await Promise.all(windowsChecks(deps, context));
  return checks.map((entry) => check(entry.id, entry.ok ? 'ok' : 'fail', entry.detail));
}

// --- the plugin-config brand check --------------------------------------
//
// A box migrated from the legacy brand keeps its plugin list in `<home>/<legacy homeDirName>/config.json`,
// a file the host never reads. The rule for that is the host's own `legacyConfigHint`, so the doctor
// asks the host rather than restating it: the specifier below is COMPUTED because nothing the
// installer ships may `require` a file outside `packages/installer/` (see `./plugins.js` for the same
// seam and `tests/migrate-cli-published-alone.test.js` for the rule). No core on disk means no host to
// ask, and the check is skipped rather than guessed.
const PLUGIN_HOST_IN_CORE = [['shared', 'plugin-host', 'index.js'], ['packages', 'shared', 'plugin-host', 'index.js']];

/** The plugin host of the layout's core, or null (the installer's own copy is the dev-tree fallback). */
function resolvePluginHost(source, fs) {
  const candidates = [
    ...(source ? PLUGIN_HOST_IN_CORE.map((segments) => path.join(source, ...segments)) : []),
    path.join(__dirname, '..', '..', 'shared', 'plugin-host', 'index.js'),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    // pack-closure: runtime-require (a file of the installed core, never a package member)
    try { return require(candidate); } catch { return null; }
  }
  return null;
}

function pluginConfigBrandCheck(deps, layout) {
  const host = resolvePluginHost(layout && layout.source, deps.fs || nodeFs);
  if (!host || typeof host.legacyConfigHint !== 'function') return null;
  const env = deps.env || process.env;
  const home = deps.home || nodeOs.homedir();
  let hint = null;
  try { hint = host.legacyConfigHint({ env, home }); } catch { return null; }
  if (!hint) return check('plugin-config-brand', 'ok', 'no plugin list is stranded in a legacy-brand config');
  return check('plugin-config-brand', 'fail',
    `${hint.legacyPlugins} plugin(s) are configured only in the legacy-brand config ${hint.legacyPath}, which this host does not read (it reads ${hint.currentPath})`,
    `move the plugins into ${hint.currentPath} (or set MEMDA_PLUGINS_CONFIG) and re-run create-memda doctor`);
}

async function runDoctor(deps, { layout, port, minNode = MIN_NODE, running = false, repoUrl = '', hasLocalSource = false, identity = null }) {
  const fs = deps.fs || nodeFs;
  const results = [];

  const nodeVer = String(deps.nodeVersion || process.version).replace(/^v/, '');
  results.push(compareVersions(nodeVer, minNode) >= 0
    ? check('node', 'ok', `Node ${nodeVer} (>= ${minNode})`)
    : check('node', 'fail', `Node ${nodeVer} is older than the required ${minNode}`, `install Node >= ${minNode} (for example with nvm or Homebrew) and re-run`));

  const platform = deps.platform || process.platform;
  if (isWindows(platform)) {
    results.push(...await win32Results(deps, { layout, identity }));
  } else {
    results.push(platform === 'darwin'
      ? check('platform', 'ok', 'macOS')
      : check('platform', 'fail', `${platform} is not supported (v1 is macOS-only)`));
  }

  const npm = deps.run('npm', ['--version']);
  results.push(npm.status === 0
    ? check('npm', 'ok', `npm ${String(npm.stdout).trim()}`)
    : check('npm', 'fail', 'npm not found on PATH', 'npm ships with Node; check your PATH'));

  const git = deps.run('git', ['--version']);
  results.push(git.status === 0
    ? check('git', 'ok', String(git.stdout).trim())
    : check('git', 'warn', 'git not found; install will download a tarball instead', 'xcode-select --install provides git'));

  if (platform === 'darwin') {
    const clt = deps.run('xcode-select', ['-p']);
    const cltPath = String(clt.stdout || '').trim();
    results.push(clt.status === 0 && cltPath && fs.existsSync(cltPath)
      ? check('xcode-clt', 'ok', `Xcode Command Line Tools at ${cltPath}`)
      : check('xcode-clt', 'warn', 'Xcode Command Line Tools not found; native modules (better-sqlite3, node-pty) may fail to build when no prebuilt binary matches',
        'run: xcode-select --install'));
  }

  if (!Number.isInteger(port) || port < 1 || port + 4 > 65535) {
    results.push(check('ports', 'fail', `base port ${port} leaves no room for the five listeners (n..n+4 must be <= 65535)`, 'pick a base port between 1024 and 65531 with --port <n>'));
  } else if (running) {
    results.push(check('ports', 'ok', `ports ${instancePorts(port).join(', ')} are held by this install`));
  } else {
    const busy = [];
    for (const p of instancePorts(port)) {
      if (!(await deps.isPortFree(p))) busy.push(p);
    }
    results.push(busy.length === 0
      ? check('ports', 'ok', `ports ${instancePorts(port).join(', ')} are free`)
      : check('ports', 'fail', `port(s) ${busy.join(', ')} already in use`, 'pick another base port with --port <n> (an install uses n..n+4)'));
  }

  try {
    const target = nearestExisting(layout.root, fs);
    const st = fs.statfsSync(target);
    const free = Number(st.bavail) * Number(st.bsize);
    const gb = (free / 1024 ** 3).toFixed(1);
    if (free < MIN_FREE_BYTES) results.push(check('disk', 'fail', `only ${gb} GB free on the volume of ${target}`));
    else if (free < WARN_FREE_BYTES) results.push(check('disk', 'warn', `${gb} GB free on the volume of ${target} (4 GB or more recommended)`));
    else results.push(check('disk', 'ok', `${gb} GB free on the volume of ${target}`));
  } catch (e) {
    results.push(check('disk', 'warn', `could not read free disk space: ${e && e.message}`));
  }

  if (!hasLocalSource) {
    results.push(repoUrl
      ? check('repo', 'ok', `release repository: ${repoUrl}`)
      : check('repo', 'warn', 'no release repository is configured (this installer is an unbaked source checkout)', 'set MEMDA_REPO_URL, pass --repo <url>, or install from a checkout with --source <path>'));
    // What a network install would target. An unbaked checkout is a warning here (and the
    // actual refusal, naming the flags, comes from acquisition); `--source` needs no identity at all.
    results.push(isBaked(identity)
      ? check('release', 'ok', `release identity: ${identitySummary(identity)}`)
      : check('release', 'warn', 'no release identity is baked into this installer (it was built from a source checkout)', 'install a published release, or pass --ref <tag> --commit <40-hex> (and --sha256 <64-hex> when git is unavailable)'));
  }
  results.push(...pluginChecks(deps, layout));
  const brandCheck = pluginConfigBrandCheck(deps, layout);
  if (brandCheck) results.push(brandCheck);
  return results;
}

function formatDoctor(results) {
  const tag = { ok: ' ok ', warn: 'warn', fail: 'FAIL' };
  return results.map((r) => `[${tag[r.level]}] ${r.id}: ${r.message}${r.hint ? `\n       -> ${r.hint}` : ''}`).join('\n');
}

const doctorFailed = (results) => results.some((r) => r.level === 'fail');

module.exports = {
  runDoctor,
  formatDoctor,
  doctorFailed,
  instancePorts,
  MIN_WINDOWS_BUILD,
  windowsBuildCheck,
  windowsOneDriveCheck,
  windowsHardLinkCheck,
  windowsRootsCheck,
  hardLinkSelfTest,
  pluginConfigBrandCheck,
};
